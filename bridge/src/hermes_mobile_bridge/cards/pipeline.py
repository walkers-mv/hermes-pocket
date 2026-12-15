"""Per-request card handling: live deltas, completed messages, and stored history.

All clients get clean text (fences and artifact MEDIA: lines removed). Only apps
that declared `cards=1` in X-Hermes-App get cards, shaped to what they declared.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import Optional

from .fence import Found, StreamFilter, strip_text
from .model import MAX_CARDS_PER_MESSAGE, Caps, artifact_card, downgrade, from_fence
from .render import estimate_height, fallback_text
from .templates import Registry

log = logging.getLogger("hermes_mobile_bridge")


def prompt(registry: Registry) -> str:
    """Per-turn instructions for card-capable apps; the template list comes from the registry."""
    section = registry.prompt_section()
    if not section:
        return ""
    return (
        "Cards: this phone app also shows small native cards inline in the chat. When a "
        "template below fits, add a fenced block for it to your reply, right after the sentence "
        "it belongs to (at most 8 per reply). The fence is removed from your text and shown as "
        "a card, so keep your prose to a one-line summary instead of repeating its contents.\n"
        "- Inside the fence: one JSON object, no comments, no trailing commas.\n"
        "- A `reply` button sends its text as the user's next message, word for word. Phrase it "
        "the way the user would ask (\"Turn off the kitchen light\"); pressing it means the user "
        "is asking, not that it's done.\n"
        "- Never make buttons that approve, allow, deny, grant or authorise anything.\n"
        "- Use real, current values you just read or set; never invent state.\n"
        "Templates:\n" + section
    )


@dataclass
class _MessageState:
    filter: StreamFilter
    fence_index: int = 0
    sent: set = field(default_factory=set)
    count: int = 0


class CardPipeline:
    def __init__(self, *, profile: str, session_id: str, caps: Optional[Caps], artifacts, registry: Registry,
                 store=None, device_id: Optional[int] = None):
        self.store = store
        self.device_id = device_id
        self.profile = profile
        self.session_id = session_id
        self.caps = caps if caps and caps.enabled else None
        self.artifacts = artifacts
        self.registry = registry
        self._messages: dict[str, _MessageState] = {}

    # ---------------------------------------------------------------- helpers
    def _is_artifact(self, path: str) -> bool:
        return self.artifacts.enabled and bool(self.artifacts.refs(self.profile, f"MEDIA:{path}"))

    def _artifact_exists(self, artifact_id: str) -> bool:
        return self.artifacts.get(self.profile, artifact_id) is not None

    def _resolve_image(self, artifact_id: str, path: str) -> bool:
        return self.artifacts.resolve_file(self.profile, artifact_id, path) is not None

    def _artifact_cards(self, arts) -> list[dict]:
        return [artifact_card(self.session_id, a.public(), self.artifacts.title(a)) for a in arts]

    def _cards(self, found: list[Found], st: _MessageState) -> list[dict]:
        out = []
        for f in found:
            if f.kind == "card":
                card, err = from_fence(f.raw, session_id=self.session_id, index=st.fence_index,
                                       registry=self.registry, artifact_exists=self._artifact_exists,
                                       resolve_image=self._resolve_image)
                st.fence_index += 1
                # Metadata only: kind, size, outcome. Never card content.
                log.info("card session=%s kind=%s author=agent bytes=%d status=%s%s", self.session_id,
                         card.get("kind"), len(f.raw.encode()), "invalid" if err else "ok",
                         f" code={err}" if err else "")
                out.append(card)
            elif f.kind == "media" and self.artifacts.enabled:
                out.extend(self._artifact_cards(self.artifacts.refs(self.profile, f"MEDIA:{f.raw}")))
        return out

    def _deliverable(self, cards: list[dict], st: _MessageState) -> list[dict]:
        """New, within the per-message cap, shaped for this app. [] for old apps."""
        out = []
        for c in cards:
            if c["id"] in st.sent:
                continue
            st.sent.add(c["id"])
            st.count += 1
            if st.count > MAX_CARDS_PER_MESSAGE:
                log.info("card session=%s dropped=over_limit", self.session_id)
                continue
            if self.caps:
                out.append(self.deliver(c))
        return out

    def deliver(self, card: dict) -> dict:
        """Shape a validated card for this app, and add the rendered-HTML link + text."""
        if self.caps.render == "html":
            # The page only gets buttons this app can act on (e.g. 1.2.x has no
            # `approve`): a dead button is worse than none.
            buttons = [b for b in card.get("actions", []) if b["action"]["type"] in self.caps.actions]
            card = {k: v for k, v in card.items() if k != "actions"}
            if buttons:
                card["actions"] = buttons
            shaped = card
        else:
            shaped = downgrade(card, self.caps)
        shaped = {**shaped, "text": fallback_text(card)}
        if self.caps.render == "html" and self.store is not None and self.device_id is not None:
            # Persist so the signed /c/{token}/ URL can re-render it; same content as the
            # stored Hermes message it came from.
            # R6: tagged with its chat, so purging the chat deletes it too.
            self.store.put_card(self.profile, card["id"], json.dumps(card, ensure_ascii=False),
                                session_id=self.session_id)
            token, exp = self.artifacts.sign(self.device_id, "card:" + card["id"])
            shaped["render"] = {"url": f"/c/{token}/", "expires_at": exp, "height": estimate_height(card)}
        return shaped

    def _state(self, message_id: str) -> _MessageState:
        st = self._messages.get(message_id)
        if st is None:
            st = self._messages[message_id] = _MessageState(StreamFilter(is_artifact=self._is_artifact))
        return st

    # ---------------------------------------------------------------- live
    def delta(self, message_id: str, text: str) -> tuple[str, list[dict]]:
        st = self._state(message_id)
        clean, found = st.filter.feed(text)
        return clean, self._deliverable(self._cards(found, st), st)

    def completed(self, message_id: str, content: str) -> tuple[str, list[dict]]:
        """Clean the final text and return any cards not already sent from deltas.

        Whatever the delta filter still holds is discarded here: assistant.completed
        carries the whole cleaned text, and the app replaces the message with it.
        """
        st = self._state(message_id)
        clean, all_cards = self.history(content)
        return clean, self._deliverable(all_cards, st)

    def clean_text(self, content: str) -> str:
        return strip_text(content, self._is_artifact)[0]

    # ---------------------------------------------------------------- history
    def history(self, content: str) -> tuple[str, list[dict]]:
        """Stored message → (clean text, validated cards in order; not yet shaped)."""
        st = _MessageState(StreamFilter())
        clean, found = strip_text(content, self._is_artifact)
        cards = self._cards(found, st)
        # Every MEDIA: reference to an owned artifact gets one card (mid-line ones too);
        # ids are per artifact, so a whole-line MEDIA: already carded is not counted twice.
        arts, outside = self.artifacts.scan(self.profile, content)
        if outside:
            # No card for paths outside this user's artifacts dir; say so (count only, no path).
            log.info("card session=%s media_outside_artifacts=%s", self.session_id, outside)
        if arts and self.store is not None:
            # W3b-B library: remember the chat that (last) referenced each artifact.
            self.store.note_artifact_sessions(self.profile, self.session_id, [a.id for a in arts])
        seen = {c["id"] for c in cards}
        for c in self._artifact_cards(arts):
            if c["id"] not in seen:
                seen.add(c["id"])
                cards.append(c)
        return clean, cards

    def annotate(self, messages: list) -> None:
        """GET /messages: strip assistant text for everyone and add `cards`.

        Card-capable apps get every card, shaped for them. Any other client still gets
        the bridge-authored artifact cards (plain envelope + `text`), so a card the live
        stream showed for an artifact is reproducible from history by anyone.
        """
        for msg in messages:
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            content = msg.get("content")
            if not isinstance(content, str):
                continue
            clean, cards = self.history(content)
            msg["content"] = clean
            if self.caps:
                shaped = [self.deliver(c) for c in cards[:MAX_CARDS_PER_MESSAGE]]
            else:
                shaped = [{**c, "text": fallback_text(c)}
                          for c in cards if c.get("kind") == "artifact" and c.get("author") == "bridge"]
                shaped = shaped[:MAX_CARDS_PER_MESSAGE]
            if shaped:
                msg["cards"] = shaped

    def clean_messages(self, messages: list) -> None:
        """run.completed carries the turn transcript: strip assistant text there too."""
        for msg in messages:
            if isinstance(msg, dict) and msg.get("role") == "assistant" and isinstance(msg.get("content"), str):
                msg["content"] = self.clean_text(msg["content"])


def event_payload(data: str) -> Optional[dict]:
    try:
        payload = json.loads(data)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None

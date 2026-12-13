import { classifyLink, hostOf, imagePlaceholderLabel, openSafeLink } from '../safeLink';

describe('classifyLink (APP-02)', () => {
  it('allows http, https and mailto only', () => {
    expect(classifyLink('https://example.com/a?b=1')).toEqual({ kind: 'web', url: 'https://example.com/a?b=1', host: 'example.com' });
    expect(classifyLink('HTTP://Example.COM:8080/')).toEqual({ kind: 'web', url: 'HTTP://Example.COM:8080/', host: 'example.com:8080' });
    expect(classifyLink('mailto:someone@example.com?subject=hi')).toEqual({
      kind: 'mail',
      url: 'mailto:someone@example.com?subject=hi',
      address: 'someone@example.com',
    });
    for (const bad of [
      'hermes://start?kind=temporary',
      'hermes://session/s1',
      'intent://scan/#Intent;scheme=zxing;end',
      'tel:+15555550100',
      'sms:+15555550100',
      'market://details?id=x',
      'javascript:alert(1)',
      'file:///sdcard/x',
      'content://x/y',
      'data:text/html,hi',
      '/relative/path',
      '#anchor',
      'https://',
      'https://:80/',
      'https://exa mple.com',
      'https://example.com/\u0000',
      'mailto:not-an-address',
      '',
      null,
      42,
    ]) {
      expect(classifyLink(bad)).toBeNull();
    }
  });

  it('shows the real host, not userinfo', () => {
    expect(hostOf('https://trusted.example@evil.example/x')).toBe('evil.example');
    expect(classifyLink('https://bridge@evil.example/')).toMatchObject({ host: 'evil.example' });
  });
});

describe('openSafeLink', () => {
  it('asks with the host before opening, and opens only on OK', async () => {
    const confirm = jest.fn();
    const open = jest.fn(async () => undefined);
    expect(openSafeLink('https://example.com/report', { confirm, open })).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(1);
    const [, message, ok] = confirm.mock.calls[0];
    expect(message).toContain('example.com');
    expect(message).toContain('https://example.com/report');
    ok();
    expect(open).toHaveBeenCalledWith('https://example.com/report');
  });

  it('ignores other schemes without asking', () => {
    const confirm = jest.fn();
    const open = jest.fn(async () => undefined);
    expect(openSafeLink('hermes://start?kind=new', { confirm, open })).toBe(false);
    expect(openSafeLink('tel:123', { confirm, open })).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});

describe('imagePlaceholderLabel (APP-01)', () => {
  it('names the host and the alt text', () => {
    expect(imagePlaceholderLabel('https://img.example/p.png?d=secret', 'chart')).toBe('Image “chart” · img.example');
    expect(imagePlaceholderLabel('https://img.example/p.png')).toBe('Image · img.example');
    expect(imagePlaceholderLabel('relative.png')).toBe('Image');
  });
});

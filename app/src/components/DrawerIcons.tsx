import type { ReactNode } from 'react';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

/**
 * Side drawer icons, paths verbatim from docs/design/drawer-nav-spec.md
 * (24 viewBox, stroke 2, round caps/joins).
 */
type IconProps = { color: string; size?: number };

function Icon({ color, size = 22, children }: IconProps & { children: ReactNode }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </Svg>
  );
}

export const MenuIcon = ({ color, size = 24 }: IconProps) => (
  <Icon color={color} size={size}>
    <Path d="M4 7h16" />
    <Path d="M4 12h16" />
    <Path d="M4 17h16" />
  </Icon>
);

export const CloseIcon = ({ color, size = 24 }: IconProps) => (
  <Icon color={color} size={size}>
    <Path d="M6 6l12 12" />
    <Path d="M18 6L6 18" />
  </Icon>
);

export const ChatsIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
  </Icon>
);

export const NotificationsIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <Path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </Icon>
);

export const ScheduledIcon = (p: IconProps) => (
  <Icon {...p}>
    <Circle cx={12} cy={12} r={9} />
    <Path d="M12 7v5l3 2" />
  </Icon>
);

/** Three board columns (docs/design/kanban-spec.md §1). */
export const KanbanIcon = (p: IconProps) => (
  <Icon {...p}>
    <Rect x={3} y={4} width={5} height={16} rx={1.5} />
    <Rect x={9.5} y={4} width={5} height={10} rx={1.5} />
    <Rect x={16} y={4} width={5} height={13} rx={1.5} />
  </Icon>
);

export const LibraryDrawerIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <Path d="M14 2v6h6" />
    <Path d="M8 13h8" />
    <Path d="M8 17h8" />
  </Icon>
);

export const AgentsIcon = (p: IconProps) => (
  <Icon {...p}>
    <Rect x={4} y={8} width={16} height={12} rx={3} />
    <Path d="M12 8V4" />
    <Path d="M9 14h.01" />
    <Path d="M15 14h.01" />
    <Path d="M2 13v2" />
    <Path d="M22 13v2" />
  </Icon>
);

export const WikiIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M4 5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2z" />
    <Path d="M4 20a2 2 0 0 0 2 2h14v-4" />
    <Path d="M9 8h6" />
  </Icon>
);

export const SettingsIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M4 6h10" />
    <Path d="M18 6h2" />
    <Circle cx={16} cy={6} r={2} />
    <Path d="M4 12h2" />
    <Path d="M10 12h10" />
    <Circle cx={8} cy={12} r={2} />
    <Path d="M4 18h10" />
    <Path d="M18 18h2" />
    <Circle cx={16} cy={18} r={2} />
  </Icon>
);

/** RD shell tabs (redesign wireframes C1-Work nav): Work = calendar board, You = person. */
export const WorkIcon = (p: IconProps) => (
  <Icon {...p}>
    <Rect x={4} y={5} width={16} height={15} rx={2} />
    <Path d="M4 10h16" />
    <Path d="M9 3v4" />
    <Path d="M15 3v4" />
  </Icon>
);

export const LibraryTabIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M4 5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2z" />
    <Path d="M4 20a2 2 0 0 0 2 2h14v-4" />
  </Icon>
);

export const YouIcon = (p: IconProps) => (
  <Icon {...p}>
    <Circle cx={12} cy={8} r={4} />
    <Path d="M4 21a8 8 0 0 1 16 0" />
  </Icon>
);

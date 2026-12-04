import Add01Icon from "@hugeicons/core-free-icons/Add01Icon";
import Archive01Icon from "@hugeicons/core-free-icons/Archive01Icon";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowLeft01Icon from "@hugeicons/core-free-icons/ArrowLeft01Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import ArrowUp01Icon from "@hugeicons/core-free-icons/ArrowUp01Icon";
import ArrowUp02Icon from "@hugeicons/core-free-icons/ArrowUp02Icon";
import BotIcon from "@hugeicons/core-free-icons/BotIcon";
import BubbleChatIcon from "@hugeicons/core-free-icons/BubbleChatIcon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import CircleIcon from "@hugeicons/core-free-icons/CircleIcon";
import ChartBreakoutSquareIcon from "@hugeicons/core-free-icons/ChartBreakoutSquareIcon";
import ComputerIcon from "@hugeicons/core-free-icons/ComputerIcon";
import ComputerRemoveIcon from "@hugeicons/core-free-icons/ComputerRemoveIcon";
import ComputerTerminal01Icon from "@hugeicons/core-free-icons/ComputerTerminal01Icon";
import Copy01Icon from "@hugeicons/core-free-icons/Copy01Icon";
import DarkModeIcon from "@hugeicons/core-free-icons/DarkModeIcon";
import Delete02Icon from "@hugeicons/core-free-icons/Delete02Icon";
import File01Icon from "@hugeicons/core-free-icons/File01Icon";
import FilterHorizontalIcon from "@hugeicons/core-free-icons/FilterHorizontalIcon";
import FileScriptIcon from "@hugeicons/core-free-icons/FileScriptIcon";
import FlashIcon from "@hugeicons/core-free-icons/FlashIcon";
import Folder01Icon from "@hugeicons/core-free-icons/Folder01Icon";
import GitBranchIcon from "@hugeicons/core-free-icons/GitBranchIcon";
import Image01Icon from "@hugeicons/core-free-icons/Image01Icon";
import InboxIcon from "@hugeicons/core-free-icons/InboxIcon";
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import Globe02Icon from "@hugeicons/core-free-icons/Globe02Icon";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import LeftToRightListBulletIcon from "@hugeicons/core-free-icons/LeftToRightListBulletIcon";
import Moon02Icon from "@hugeicons/core-free-icons/Moon02Icon";
import MinusSignIcon from "@hugeicons/core-free-icons/MinusSignIcon";
import MoreHorizontalIcon from "@hugeicons/core-free-icons/MoreHorizontalIcon";
import Mic01Icon from "@hugeicons/core-free-icons/Mic01Icon";
import Note01Icon from "@hugeicons/core-free-icons/Note01Icon";
import Notification01Icon from "@hugeicons/core-free-icons/Notification01Icon";
import PencilEdit01Icon from "@hugeicons/core-free-icons/PencilEdit01Icon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import Robot01Icon from "@hugeicons/core-free-icons/Robot01Icon";
import Refresh01Icon from "@hugeicons/core-free-icons/Refresh01Icon";
import Search01Icon from "@hugeicons/core-free-icons/Search01Icon";
import Settings01Icon from "@hugeicons/core-free-icons/Settings01Icon";
import Share02Icon from "@hugeicons/core-free-icons/Share02Icon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import Sun03Icon from "@hugeicons/core-free-icons/Sun03Icon";
import SourceCodeIcon from "@hugeicons/core-free-icons/SourceCodeIcon";
import SparklesIcon from "@hugeicons/core-free-icons/SparklesIcon";
import StarIcon from "@hugeicons/core-free-icons/StarIcon";
import TextWrapIcon from "@hugeicons/core-free-icons/TextWrapIcon";
import Tick02Icon from "@hugeicons/core-free-icons/Tick02Icon";
import UserGroupIcon from "@hugeicons/core-free-icons/UserGroupIcon";
import UnfoldMoreIcon from "@hugeicons/core-free-icons/UnfoldMoreIcon";
import ViewIcon from "@hugeicons/core-free-icons/ViewIcon";
import Wrench01Icon from "@hugeicons/core-free-icons/Wrench01Icon";
import { HugeiconsIcon } from "@hugeicons/react-native";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";

import { useColors } from "./theme";

// Exact MonoCode Native SVGs where Hugeicons free set lacks the glyph or orientation.
const CUSTOM_SVG_PATHS = {
  /** Rounded squircle with left sidebar bar at x=8.5 (DESIGN.md Section 4.2). */
  sidebar: [
    "M11 3H13C16.7712 3 18.6569 3 19.8284 4.17157C21 5.34315 21 7.22876 21 11V13C21 16.7712 21 18.6569 19.8284 19.8284C18.6569 21 16.7712 21 13 21H11C7.22876 21 5.34315 21 4.17157 19.8284C3 18.6569 3 16.7712 3 13V11C3 7.22876 3 5.34315 4.17157 4.17157C5.34315 3 7.22876 3 11 3Z",
    "M8.5 8L8.5 16",
  ],
  /** Document with + and - diff marks at bottom-left (crates/monocode-gpui/assets/hugeicons/file-diff.svg). */
  fileDiff: [
    "M5.9925 12V18M9 14.9925L3 14.9925",
    "M3 22H9",
    "M13 22C16.7712 22 18.6569 22 19.8284 20.8284C21 19.6569 21 17.7712 21 14V10.6569C21 9.83935 21 9.4306 20.8478 9.06306C20.6955 8.69552 20.4065 8.40649 19.8284 7.82843L15.0919 3.09188C14.593 2.593 14.3436 2.34355 14.0345 2.19575C13.9702 2.165 13.9044 2.13772 13.8372 2.11401C13.5141 2 13.1614 2 12.4558 2C9.21082 2 7.58831 2 6.48933 2.88607C6.26732 3.06508 6.06508 3.26731 5.88608 3.48933C5.14374 4.41003 5.02332 5.69818 5.00378 8M14 2.5V3C14 5.82843 14 7.24264 14.8787 8.12132C15.7574 9 17.1716 9 20 9H20.5",
  ],
} as const;

type CustomIconName = keyof typeof CUSTOM_SVG_PATHS;

function isCustomIcon(name: IconName): name is CustomIconName {
  return name in CUSTOM_SVG_PATHS;
}

// Hugeicons, the same set as the desktop chrome (src/shared/ui/icons.tsx).
// Deep imports keep the full catalog out of the bundle.
const icons = {
  more: MoreHorizontalIcon,
  search: Search01Icon,
  close: Cancel01Icon,
  add: Add01Icon,
  compose: PencilEdit02Icon,
  chat: BubbleChatIcon,
  settings: Settings01Icon,
  folder: Folder01Icon,
  file: File01Icon,
  send: ArrowUp02Icon,
  mic: Mic01Icon,
  chevronDown: ArrowDown01Icon,
  chevronUp: ArrowUp01Icon,
  chevronLeft: ArrowLeft01Icon,
  chevronUpDown: UnfoldMoreIcon,
  chevronRight: ArrowRight01Icon,
  branch: GitBranchIcon,
  computer: ComputerIcon,
  computerOff: ComputerRemoveIcon,
  sparkle: SparklesIcon,
  star: StarIcon,
  terminal: ComputerTerminal01Icon,
  list: LeftToRightListBulletIcon,
  explorer: FileScriptIcon,
  source: SourceCodeIcon,
  preview: ViewIcon,
  wrap: TextWrapIcon,
  edit: PencilEdit01Icon,
  robot: Robot01Icon,
  wrench: Wrench01Icon,
  minus: MinusSignIcon,
  copy: Copy01Icon,
  trash: Delete02Icon,
  check: Tick02Icon,
  refresh: Refresh01Icon,
  metrics: ChartBreakoutSquareIcon,
  inbox: InboxIcon,
  image: Image01Icon,
  notifications: Notification01Icon,
  note: Note01Icon,
  automation: FlashIcon,
  bot: BotIcon,
  lock: LockIcon,
  /** A machine reached over the network, as the desktop rail marks remote projects. */
  globe: Globe02Icon,
  shield: Shield01Icon,
  filter: FilterHorizontalIcon,
  appearance: DarkModeIcon,
  sun: Sun03Icon,
  moon: Moon02Icon,
  info: InformationCircleIcon,
  archive: Archive01Icon,
  people: UserGroupIcon,
  layers: Layers01Icon,
  /** Orchestrator mark (matches desktop Share02Icon / share.svg). */
  share: Share02Icon,
  circle: CircleIcon,
};

export type IconName = keyof typeof icons | CustomIconName;

export function Icon({
  name,
  size = 20,
  color: givenColor,
  strokeWidth = 1.75,
}: {
  name: IconName;
  size?: number;
  color?: ColorValue;
  strokeWidth?: number;
}) {
  const colors = useColors();
  const color = givenColor ?? colors.content;
  if (isCustomIcon(name)) {
    return (
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {CUSTOM_SVG_PATHS[name].map((d, index) => (
          <Path
            key={index}
            d={d}
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </Svg>
    );
  }
  return <HugeiconsIcon icon={icons[name]} size={size} color={color} strokeWidth={strokeWidth} />;
}

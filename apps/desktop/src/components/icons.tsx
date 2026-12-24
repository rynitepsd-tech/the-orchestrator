/**
 * The app's icon set: one import point over lucide, so size, stroke weight and
 * accessibility are decided once.
 *
 * Icons are decorative (aria-hidden); the enclosing control carries the
 * accessible name. Stroke follows currentColor. No emoji and no glyph
 * characters (▸ ✕ ↑) in chrome: they change shape and weight with the font.
 */

import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  BadgeCheck,
  Bookmark,
  Bot,
  ChartNoAxesColumn,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Copy,
  CornerDownLeft,
  Cpu,
  Download,
  Ellipsis,
  Expand,
  ExternalLink,
  Eye,
  FileDiff,
  FileImage,
  FilePlus2,
  FileText,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequestArrow,
  Globe,
  History,
  Hourglass,
  Inbox,
  Info,
  KeyRound,
  Layers,
  ListTodo,
  LockOpen,
  type LucideIcon,
  type LucideProps,
  Monitor,
  Moon,
  OctagonX,
  PanelLeft,
  PanelRight,
  Paperclip,
  Pencil,
  Pin,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  ShieldQuestionMark,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  SquareTerminal,
  Star,
  Sun,
  Telescope,
  Trash2,
  TriangleAlert,
  Undo2,
  Users,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type { JSX } from "react";

export type IconProps = Omit<LucideProps, "ref">;
export type IconComponent = (props: IconProps) => JSX.Element;

function icon(Glyph: LucideIcon): IconComponent {
  return function Icon({ size = 15, strokeWidth = 1.75, ...rest }: IconProps): JSX.Element {
    return <Glyph size={size} strokeWidth={strokeWidth} aria-hidden="true" {...rest} />;
  };
}

export const AlertIcon = icon(TriangleAlert);
export const ArchiveIcon = icon(Archive);
export const ArrowDownIcon = icon(ArrowDown);
export const ArrowUpIcon = icon(ArrowUp);
export const ArrowUpRightIcon = icon(ArrowUpRight);
export const BoltIcon = icon(Zap);
export const BookmarkIcon = icon(Bookmark);
export const BotIcon = icon(Bot);
export const BranchIcon = icon(GitBranch);
export const ChartIcon = icon(ChartNoAxesColumn);
export const CheckCircleIcon = icon(CircleCheck);
export const CheckIcon = icon(Check);
export const ChevronDownIcon = icon(ChevronDown);
export const ChevronLeftIcon = icon(ChevronLeft);
export const ChevronRightIcon = icon(ChevronRight);
export const ChevronsIcon = icon(ChevronsUpDown);
export const ClockIcon = icon(Clock);
export const CloseIcon = icon(X);
export const CommitIcon = icon(GitCommitHorizontal);
export const ComposeIcon = icon(SquarePen);
export const CopyIcon = icon(Copy);
export const CpuIcon = icon(Cpu);
export const DashedCircleIcon = icon(CircleDashed);
export const DiffIcon = icon(FileDiff);
export const DownloadIcon = icon(Download);
export const EnterIcon = icon(CornerDownLeft);
export const ErrorIcon = icon(CircleAlert);
/** Extended context: a larger window. */
export const ExpandIcon = icon(Expand);
export const ExternalIcon = icon(ExternalLink);
export const EyeIcon = icon(Eye);
export const FailIcon = icon(CircleX);
export const FileIcon = icon(FileText);
export const FilePlusIcon = icon(FilePlus2);
export const FolderIcon = icon(Folder);
export const FolderPlusIcon = icon(FolderPlus);
export const GearIcon = icon(Settings);
export const GlobeIcon = icon(Globe);
export const HistoryIcon = icon(History);
/** Slow mode: cheaper, lower-priority service. */
export const HourglassIcon = icon(Hourglass);
export const ImageIcon = icon(FileImage);
export const InboxIcon = icon(Inbox);
export const InfoIcon = icon(Info);
export const KeyIcon = icon(KeyRound);
export const LayersIcon = icon(Layers);
export const MonitorIcon = icon(Monitor);
export const MoonIcon = icon(Moon);
export const MoreIcon = icon(Ellipsis);
export const PanelLeftIcon = icon(PanelLeft);
export const PanelRightIcon = icon(PanelRight);
export const PaperclipIcon = icon(Paperclip);
export const PencilIcon = icon(Pencil);
export const PinIcon = icon(Pin);
export const PlugIcon = icon(Plug);
export const PlusIcon = icon(Plus);
export const PullRequestIcon = icon(GitPullRequestArrow);
export const RefreshIcon = icon(RefreshCw);
export const ReviewedIcon = icon(BadgeCheck);
export const SearchIcon = icon(Search);
/** Approval mode "Manual": every gated tool asks. */
export const ShieldAskIcon = icon(ShieldQuestionMark);
/** Approval mode "Auto edits". */
export const ShieldCheckIcon = icon(ShieldCheck);
export const SlidersIcon = icon(SlidersHorizontal);
export const SparklesIcon = icon(Sparkles);
export const StarIcon = icon(Star);
export const StopIcon = icon(Square);
export const StoppedIcon = icon(OctagonX);
export const SunIcon = icon(Sun);
export const TelescopeIcon = icon(Telescope);
export const TerminalIcon = icon(SquareTerminal);
export const TodoIcon = icon(ListTodo);
export const TrashIcon = icon(Trash2);
export const UnarchiveIcon = icon(ArchiveRestore);
export const UndoIcon = icon(Undo2);
/** Approval mode "Full access". */
export const UnlockIcon = icon(LockOpen);
export const UsersIcon = icon(Users);
export const WorktreeIcon = icon(FolderGit2);
export const WrenchIcon = icon(Wrench);

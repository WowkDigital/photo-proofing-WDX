import {
  Activity,
  AlertCircle,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  Database,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FileText,
  Filter,
  FolderPlus,
  Grid2x2,
  Grid3x3,
  Image,
  KeyRound,
  LayoutGrid,
  Lock,
  LogIn,
  LogOut,
  MessageSquare,
  Moon,
  Plus,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Star,
  Sun,
  Tag,
  Terminal,
  Trash2,
  Unlock,
  Upload,
  X,
  createElement,
  createIcons,
} from 'lucide';

const USED_ICONS = {
  Activity,
  AlertCircle,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  Database,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FileText,
  Filter,
  FolderPlus,
  Grid2x2,
  Grid3x3,
  Image,
  KeyRound,
  LayoutGrid,
  Lock,
  LogIn,
  LogOut,
  MessageSquare,
  Moon,
  Plus,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Star,
  Sun,
  Tag,
  Terminal,
  Trash2,
  Unlock,
  Upload,
  X,
};

export function renderIcons(): void {
  createIcons({
    icons: USED_ICONS,
    nameAttr: 'data-lucide',
  });
}

export function icon(name: string, className = 'w-4 h-4'): string {
  return `<i data-lucide="${name}" class="${className}" aria-hidden="true"></i>`;
}

export function iconSvg(
  name: 'Check' | 'Circle' | 'MessageSquare',
  className = 'w-4 h-4'
): SVGElement {
  const el = createElement(USED_ICONS[name]);
  el.setAttribute('class', className);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

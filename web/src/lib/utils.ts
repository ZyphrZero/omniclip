import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export {
  BILI_SUBVIEWS,
  DEFAULT_BILI_FILENAME_SAMPLE,
  DEFAULT_BILI_FILENAME_TEMPLATE,
  DEFAULT_STUDIO_ROUTE,
  DEFAULT_SUBVIEW_FOR_VIEW,
  FILENAME_TEMPLATE_TOKENS,
  isSameStudioRoute,
  isWorkspaceView,
  legacyTabToRoute,
  normalizeStudioRoute,
  PARSE_SUBVIEWS,
  parseRouteFromSearch,
  readRouteFromLocation,
  renderBiliFilenamePreview,
  routeToLegacyTab,
  serializeRouteToUrl,
  SETTINGS_SUBVIEWS,
  WORKSPACE_SUBVIEWS,
} from './platforms'

import { useId } from 'react'

import type { CookiePlatformKey, PlatformId } from '@/lib/types'
import { cn } from '@/lib/utils'

export type BrandLogoPlatform =
  | 'douyin'
  | 'xiaohongshu'
  | 'rednote'
  | 'bilibili'
  | 'netease'
  | 'doubao'
  | 'weibo'
  | 'kuaishou'
  | 'toutiao'
  | 'jimeng'
  | 'twitter'

export type PlatformLogoSize = 'xs' | 'sm' | 'md' | 'lg'

export interface PlatformLogoProps {
  platform: BrandLogoPlatform | CookiePlatformKey | PlatformId
  size?: PlatformLogoSize
  variant?: 'tile' | 'glyph'
  title?: string
  className?: string
}

// ==================== Official Brand Vector Geometries ====================

// Douyin / TikTok official musical note (24x24)
const DOUYIN_NOTE_PATH =
  'M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z'

// Xiaohongshu official wordmark (24x24)
const XIAOHONGSHU_WORDMARK_PATH =
  'M22.405 9.879c.002.016.01.02.07.019h.725a.797.797 0 0 0 .78-.972.794.794 0 0 0-.884-.618.795.795 0 0 0-.692.794c0 .101-.002.666.001.777zm-11.509 4.808c-.203.001-1.353.004-1.685.003a2.528 2.528 0 0 1-.766-.126.025.025 0 0 0-.03.014L7.7 16.127a.025.025 0 0 0 .01.032c.111.06.336.124.495.124.66.01 1.32.002 1.981 0 .01 0 .02-.006.023-.015l.712-1.545a.025.025 0 0 0-.024-.036zM.477 9.91c-.071 0-.076.002-.076.01a.834.834 0 0 0-.01.08c-.027.397-.038.495-.234 3.06-.012.24-.034.389-.135.607-.026.057-.033.042.003.112.046.092.681 1.523.787 1.74.008.015.011.02.017.02.008 0 .033-.026.047-.044.147-.187.268-.391.371-.606.306-.635.44-1.325.486-1.706.014-.11.021-.22.03-.33l.204-2.616.022-.293c.003-.029 0-.033-.03-.034zm7.203 3.757a1.427 1.427 0 0 1-.135-.607c-.004-.084-.031-.39-.235-3.06a.443.443 0 0 0-.01-.082c-.004-.011-.052-.008-.076-.008h-1.48c-.03.001-.034.005-.03.034l.021.293c.076.982.153 1.964.233 2.946.05.4.186 1.085.487 1.706.103.215.223.419.37.606.015.018.037.051.048.049.02-.003.742-1.642.804-1.765.036-.07.03-.055.003-.112zm3.861-.913h-.872a.126.126 0 0 1-.116-.178l1.178-2.625a.025.025 0 0 0-.023-.035l-1.318-.003a.148.148 0 0 1-.135-.21l.876-1.954a.025.025 0 0 0-.023-.035h-1.56c-.01 0-.02.006-.024.015l-.926 2.068c-.085.169-.314.634-.399.938a.534.534 0 0 0-.02.191.46.46 0 0 0 .23.378.981.981 0 0 0 .46.119h.59c.041 0-.688 1.482-.834 1.972a.53.53 0 0 0-.023.172.465.465 0 0 0 .23.398c.15.092.342.12.475.12l1.66-.001c.01 0 .02-.006.023-.015l.575-1.28a.025.025 0 0 0-.024-.035zm-6.93-4.937H3.1a.032.032 0 0 0-.034.033c0 1.048-.01 2.795-.01 6.829 0 .288-.269.262-.28.262h-.74c-.04.001-.044.004-.04.047.001.037.465 1.064.555 1.263.01.02.03.033.051.033.157.003.767.009.938-.014.153-.02.3-.06.438-.132.3-.156.49-.419.595-.765.052-.172.075-.353.075-.533.002-2.33 0-4.66-.007-6.991a.032.032 0 0 0-.032-.032zm11.784 6.896c0-.014-.01-.021-.024-.022h-1.465c-.048-.001-.049-.002-.05-.049v-4.66c0-.072-.005-.07.07-.07h.863c.08 0 .075.004.075-.074V8.393c0-.082.006-.076-.08-.076h-3.5c-.064 0-.075-.006-.075.073v1.445c0 .083-.006.077.08.077h.854c.075 0 .07-.004.07.07v4.624c0 .095.008.084-.085.084-.37 0-1.11-.002-1.304 0-.048.001-.06.03-.06.03l-.697 1.519s-.014.025-.008.036c.006.01.013.008.058.008 1.748.003 3.495.002 5.243.002.03-.001.034-.006.035-.033v-1.539zm4.177-3.43c0 .013-.007.023-.02.024-.346.006-.692.004-1.037.004-.014-.002-.022-.01-.022-.024-.005-.434-.007-.869-.01-1.303 0-.072-.006-.071.07-.07l.733-.003c.041 0 .081.002.12.015.093.025.16.107.165.204.006.431.002 1.153.001 1.153zm2.67.244a1.953 1.953 0 0 0-.883-.222h-.18c-.04-.001-.04-.003-.042-.04V10.21c0-.132-.007-.263-.025-.394a1.823 1.823 0 0 0-.153-.53 1.533 1.533 0 0 0-.677-.71 2.167 2.167 0 0 0-1-.258c-.153-.003-.567 0-.72 0-.07 0-.068.004-.068-.065V7.76c0-.031-.01-.041-.046-.039H17.93s-.016 0-.023.007c-.006.006-.008.012-.008.023v.546c-.008.036-.057.015-.082.022h-.95c-.022.002-.028.008-.03.032v1.481c0 .09-.004.082.082.082h.913c.082 0 .072.128.072.128V11.19s.003.117-.06.117h-1.482c-.068 0-.06.082-.06.082v1.445s-.01.068.064.068h1.457c.082 0 .076-.006.076.079v3.225c0 .088-.007.081.082.081h1.43c.09 0 .082.007.082-.08v-3.27c0-.029.006-.035.033-.035l2.323-.003c.098 0 .191.02.28.061a.46.46 0 0 1 .274.407c.008.395.003.79.003 1.185 0 .259-.107.367-.33.367h-1.218c-.023.002-.029.008-.028.033.184.437.374.871.57 1.303a.045.045 0 0 0 .04.026c.17.005.34.002.51.003.15-.002.517.004.666-.01a2.03 2.03 0 0 0 .408-.075c.59-.18.975-.698.976-1.313v-1.981c0-.128-.01-.254-.034-.38 0 .078-.029-.641-.724-.998z'

// Bilibili official small TV (24x24)
const BILIBILI_TV_PATH =
  'M17.813 4.653h.854c1.51.054 2.769.578 3.773 1.574 1.004.995 1.524 2.249 1.56 3.76v7.36c-.036 1.51-.556 2.769-1.56 3.773s-2.262 1.524-3.773 1.56H5.333c-1.51-.036-2.769-.556-3.773-1.56S.036 18.858 0 17.347v-7.36c.036-1.511.556-2.765 1.56-3.76 1.004-.996 2.262-1.52 3.773-1.574h.774l-1.174-1.12a1.234 1.234 0 0 1-.373-.906c0-.356.124-.658.373-.907l.027-.027c.267-.249.573-.373.92-.373.347 0 .653.124.92.373L9.653 4.44c.071.071.134.142.187.213h4.267a.836.836 0 0 1 .16-.213l2.853-2.747c.267-.249.573-.373.92-.373.347 0 .662.151.929.4.267.249.391.551.391.907 0 .355-.124.657-.373.906zM5.333 7.24c-.746.018-1.373.276-1.88.773-.506.498-.769 1.13-.786 1.894v7.52c.017.764.28 1.395.786 1.893.507.498 1.134.756 1.88.773h13.334c.746-.017 1.373-.275 1.88-.773.506-.498.769-1.129.786-1.893v-7.52c-.017-.765-.28-1.396-.786-1.894-.507-.497-1.134-.755-1.88-.773zM8 11.107c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c0-.373.129-.689.386-.947.258-.257.574-.386.947-.386zm8 0c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c.017-.391.15-.711.4-.96.249-.249.56-.373.933-.373Z'

// NetEase Cloud Music official spiral treble clef (24x24, evenodd fill)
const NETEASE_CLEF_PATH =
  'M13.046 9.388a4 4 0 0 0-.66.19c-.809.312-1.447.991-1.666 1.775a2.3 2.3 0 0 0-.074.81a1.85 1.85 0 0 0 .764 1.35a1.483 1.483 0 0 0 2.01-.286c.406-.531.355-1.183.24-1.636c-.098-.387-.22-.816-.345-1.249a65 65 0 0 1-.269-.954m-.82 10.07c-3.984 0-7.224-3.24-7.224-7.223c0-.98.226-3.02 1.884-4.822A7.2 7.2 0 0 1 9.502 5.6a.792.792 0 1 1 .587 1.472a5.62 5.62 0 0 0-2.795 2.462a5.54 5.54 0 0 0-.707 2.7a5.645 5.645 0 0 0 5.638 5.638c1.844 0 3.627-.953 4.542-2.428c1.042-1.68.772-3.931-.627-5.238a3.3 3.3 0 0 0-1.437-.777c.172.589.334 1.18.494 1.772c.284 1.12.1 2.181-.519 2.989c-.39.51-.956.888-1.592 1.064a3.04 3.04 0 0 1-2.58-.44a3.45 3.45 0 0 1-1.44-2.514c-.04-.467.002-.93.128-1.376c.35-1.256 1.356-2.339 2.622-2.826a5.5 5.5 0 0 1 .823-.246l-.134-.505c-.37-1.371.25-2.579 1.547-3.007a2.4 2.4 0 0 1 1.025-.105c.792.09 1.476.592 1.709 1.023c.258.507-.096 1.153-.706 1.153a.8.8 0 0 1-.54-.213c-.088-.08-.163-.174-.259-.247a.83.83 0 0 0-.632-.166a.81.81 0 0 0-.634.551c-.056.191-.031.406.02.595c.07.256.159.597.217.82c1.11.098 2.162.54 2.97 1.296c1.974 1.844 2.35 4.886.892 7.233c-1.197 1.93-3.509 3.177-5.889 3.177z'

// Sina Weibo official eye + signal waves (24x24)
const WEIBO_PATH =
  'M10.098 20.323c-3.977.391-7.414-1.406-7.672-4.02-.259-2.609 2.759-5.047 6.74-5.441 3.979-.394 7.413 1.404 7.671 4.018.259 2.6-2.759 5.049-6.737 5.439l-.002.004zM9.05 17.219c-.384.616-1.208.884-1.829.602-.612-.279-.793-.991-.406-1.593.379-.595 1.176-.861 1.793-.601.622.263.82.972.442 1.592zm1.27-1.627c-.141.237-.449.353-.689.253-.236-.09-.313-.361-.177-.586.138-.227.436-.346.672-.24.239.09.315.36.18.601l.014-.028zm.176-2.719c-1.893-.493-4.033.45-4.857 2.118-.836 1.704-.026 3.591 1.886 4.21 1.983.64 4.318-.341 5.132-2.179.8-1.793-.201-3.642-2.161-4.149zm7.563-1.224c-.346-.105-.57-.18-.405-.615.375-.977.42-1.804 0-2.404-.781-1.112-2.915-1.053-5.364-.03 0 0-.766.331-.571-.271.376-1.217.315-2.224-.27-2.809-1.338-1.337-4.869.045-7.888 3.08C1.309 10.87 0 13.273 0 15.348c0 3.981 5.099 6.395 10.086 6.395 6.536 0 10.888-3.801 10.888-6.82 0-1.822-1.547-2.854-2.915-3.284v.01zm1.908-5.092c-.766-.856-1.908-1.187-2.96-.962-.436.09-.706.511-.616.932.09.42.511.691.932.602.511-.105 1.067.044 1.442.465.376.421.466.977.316 1.473-.136.406.089.856.51.992.405.119.857-.105.992-.512.33-1.021.12-2.178-.646-3.035l.03.045zm2.418-2.195c-1.576-1.757-3.905-2.419-6.054-1.968-.496.104-.812.587-.706 1.081.104.496.586.813 1.082.707 1.532-.331 3.185.15 4.296 1.383 1.112 1.246 1.429 2.943.947 4.416-.165.48.106 1.007.586 1.157.479.165.991-.104 1.157-.586.675-2.088.241-4.478-1.338-6.235l.03.045z'

// Kuaishou official twin-reel camcorder mark (24x24)
const KUAISHOU_PATH =
  'M18.315 12.264c2.33 0 4.218 1.88 4.218 4.2V19.8c0 2.32-1.888 4.2-4.218 4.2h-6.202a4.22 4.22 0 0 1-4.023-2.938l-3.676 1.833a2.04 2.04 0 0 1-2.731-.903a2 2 0 0 1-.216-.907v-5.94a2.03 2.03 0 0 1 2.035-2.024a2.04 2.04 0 0 1 .919.218l3.673 1.85a4.22 4.22 0 0 1 4.02-2.925zm-.062 2.162h-6.078c-1.153 0-2.09.921-2.108 2.065v3.247c0 1.148.925 2.081 2.073 2.1h6.113c1.153 0 2.09-.922 2.109-2.065v-3.247a2.104 2.104 0 0 0-2.074-2.1zM4.18 15.72a.554.554 0 0 0-.555.542v3.734a.556.556 0 0 0 .798.496l.01-.004l3.463-1.756V17.51l-3.467-1.73a.56.56 0 0 0-.249-.06M9.28 0a5.67 5.67 0 0 1 4.98 2.965a4.92 4.92 0 0 1 3.36-1.317c2.714 0 4.913 2.177 4.913 4.863s-2.2 4.863-4.912 4.863a4.92 4.92 0 0 1-3.996-2.034a5.65 5.65 0 0 1-4.345 2.034c-3.131 0-5.67-2.546-5.67-5.687S6.149 0 9.28 0m8.34 3.926c-1.441 0-2.61 1.157-2.61 2.585s1.169 2.585 2.61 2.585c1.443 0 2.612-1.157 2.612-2.585s-1.169-2.585-2.611-2.585zM9.28 2.287a3.395 3.395 0 0 0-3.39 3.4c0 1.877 1.518 3.4 3.39 3.4a3.395 3.395 0 0 0 3.39-3.4c0-1.878-1.518-3.4-3.39-3.4'

// Toutiao official slanted red ribbon & "头条" mark (48x48, evenodd fill)
const TOUTIAO_RIBBON_PATH =
  'm4 36.887l40-2.092V11.113L4 13.205zm20.963-18.333s.933.677 1.035.745c.667.459 1.548 1.065 2.917 1.694c-1.26.386-2.709.768-4.382 1.136v2.314c3.191-.686 5.692-1.463 7.667-2.251c1.95.564 4.472 1.079 7.781 1.446v-2.314a52 52 0 0 1-4.474-.702a17.5 17.5 0 0 0 3.614-2.682v-.354h.004v-2.169h-.004l-.525.028l-8.974.47l-2.324-.963zm3.547-.412l7.475-.392c-.82.6-1.978 1.305-3.715 2.04c-1.73-.553-2.902-1.137-3.76-1.648m-11.798-2.094l2.459-.128c-.062 4.621-.148 7.388-.82 9.557l5.095-.267v2.17l-6.107.318c-.976 1.569-2.493 3.046-4.867 5.14l-3.874.205q.215-.183.416-.358l.074-.064c2.388-2.07 4.03-3.494 5.142-4.76l-6.228.324V26.02l7.718-.405c.86-1.97.928-4.717.992-9.567m-1.81 1.419v2.42L9.43 19.39v-2.417zM9.43 21.064v2.42l5.472.499v-2.42zm21.552 5.922l-6.449.338v-2.17l6.45-.337v-1.235l2.518-.128v1.23l6.48-.339v2.17l-6.48.34v4.888l-2.519.132zM21.06 28.59l-2.97.153l2.386 3.682l2.97-.153zm13.587-.712l2.966-.154l2.386 3.682l-2.966.154zm-4.75.247l-2.97.158l-2.386 3.929l2.97-.154z'

// Doubao AI official 4-part color swirl (24x24)
const DOUBAO_PATHS = [
  {
    d: 'M5.31 15.756c.172-3.75 1.883-5.999 2.549-6.739-3.26 2.058-5.425 5.658-6.358 8.308v1.12C1.501 21.513 4.226 24 7.59 24a6.59 6.59 0 002.2-.375c.353-.12.7-.248 1.039-.378.913-.899 1.65-1.91 2.243-2.992-4.877 2.431-7.974.072-7.763-4.5l.002.001z',
    fill: '#1E37FC',
  },
  {
    d: 'M22.57 10.283c-1.212-.901-4.109-2.404-7.397-2.8.295 3.792.093 8.766-2.1 12.773a12.782 12.782 0 01-2.244 2.992c3.764-1.448 6.746-3.457 8.596-5.219 2.82-2.683 3.353-5.178 3.361-6.66a2.737 2.737 0 00-.216-1.084v-.002z',
    fill: '#37E1BE',
  },
  {
    d: 'M14.303 1.867C12.955.7 11.248 0 9.39 0 7.532 0 5.883.677 4.545 1.807 2.791 3.29 1.627 5.557 1.5 8.125v9.201c.932-2.65 3.097-6.25 6.357-8.307.5-.318 1.025-.595 1.569-.829 1.883-.801 3.878-.932 5.746-.706-.222-2.83-.718-5.002-.87-5.617h.001z',
    fill: '#A569FF',
  },
  {
    d: 'M17.305 4.961a199.47 199.47 0 01-1.08-1.094c-.202-.213-.398-.419-.586-.622l-1.333-1.378c.151.615.648 2.786.869 5.617 3.288.395 6.185 1.898 7.396 2.8-1.306-1.275-3.475-3.487-5.266-5.323z',
    fill: '#1E37FC',
  },
] as const

// Jimeng AI official two-piece crescent spark (24x24)
const JIMENG_PRIMARY_PATH =
  'M5.257 1.808C8.768 6.74 14.431 9.45 20.064 8.403a7.398 7.398 0 001.281-.38c.855-.33 1.975 1.01 1.326 1.658-.43.428-.84.82-1.208 1.147a51.149 51.149 0 01-8.389 6.044 51.146 51.146 0 01-9.49 4.263c-.453.15-.98.304-1.546.457-.885.238-1.484-1.4-.77-1.975.378-.306.713-.617.978-.927C5.969 14.336 6.299 8.174 3.717 2.697a18.2 18.2 0 01-.364-.84C2.995.98 4.042.335 4.656 1.055c.243.284.453.545.601.753z'

const JIMENG_SECONDARY_PATH =
  'M19.53 13.695c-2.324 2.863-2.816 5.944-2.378 8.583l.024.16c.117.79-.816 1.277-1.448.788a12.813 12.813 0 00-.093-.072c-2.12-1.614-4.62-2.828-7.948-2.446a27.95 27.95 0 006.086-2.627c2.21-1.275 4.147-2.774 5.756-4.386z'

// X (Twitter) official geometric X mark (24x24)
const X_TWITTER_PATH =
  'M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z'

// ==================== Tile Surface & Sizing ====================

const TILE_SIZE_CLASSES: Record<PlatformLogoSize, string> = {
  xs: 'size-4.5 rounded-[5px]',
  sm: 'size-6 rounded-[7px]',
  md: 'size-9 rounded-[10px]',
  lg: 'size-11 rounded-[13px]',
}

type CanonicalBrandKey = Exclude<BrandLogoPlatform, 'rednote'>

function toCanonicalBrandKey(
  platform: PlatformLogoProps['platform'],
): CanonicalBrandKey {
  switch (platform) {
    case 'douyin':
    case 'douyinhome':
      return 'douyin'
    case 'xiaohongshu':
    case 'rednote':
      return 'xiaohongshu'
    case 'bilibili':
      return 'bilibili'
    case 'netease':
      return 'netease'
    case 'doubao':
      return 'doubao'
    case 'weibo':
      return 'weibo'
    case 'kuaishou':
      return 'kuaishou'
    case 'toutiao':
      return 'toutiao'
    case 'jimeng':
      return 'jimeng'
    case 'twitter':
      return 'twitter'
    default:
      return 'douyin'
  }
}

const GLYPH_SIZE_CLASSES: Record<
  CanonicalBrandKey,
  Record<PlatformLogoSize, string>
> = {
  douyin: {
    xs: 'size-3',
    sm: 'size-4',
    md: 'size-5.5',
    lg: 'size-6.5',
  },
  xiaohongshu: {
    xs: 'size-3.75',
    sm: 'size-4.75',
    md: 'size-7',
    lg: 'size-8.5',
  },
  bilibili: {
    xs: 'size-3',
    sm: 'size-3.75',
    md: 'size-5',
    lg: 'size-6',
  },
  netease: {
    xs: 'size-3.5',
    sm: 'size-4.5',
    md: 'size-6.25',
    lg: 'size-7.5',
  },
  doubao: {
    xs: 'size-3.25',
    sm: 'size-4.25',
    md: 'size-6',
    lg: 'size-7',
  },
  weibo: {
    xs: 'size-3.25',
    sm: 'size-4.25',
    md: 'size-5.75',
    lg: 'size-7',
  },
  kuaishou: {
    xs: 'size-3',
    sm: 'size-4',
    md: 'size-5.5',
    lg: 'size-6.5',
  },
  toutiao: {
    xs: 'size-4',
    sm: 'size-5.25',
    md: 'size-7.75',
    lg: 'size-9.5',
  },
  jimeng: {
    xs: 'size-3.25',
    sm: 'size-4.25',
    md: 'size-6',
    lg: 'size-7',
  },
  twitter: {
    xs: 'size-2.75',
    sm: 'size-3.75',
    md: 'size-5',
    lg: 'size-6',
  },
}

const TILE_SURFACE_CLASSES: Record<
  CanonicalBrandKey,
  { base: string; elevatedShadow: string }
> = {
  douyin: {
    base: 'bg-[linear-gradient(145deg,#202330_0%,#10121a_56%,#08090d_100%)] text-white ring-1 ring-inset ring-white/18',
    elevatedShadow:
      'shadow-[0_8px_18px_-8px_rgba(0,0,0,0.65),0_0_0_1px_rgba(37,244,238,0.12)]',
  },
  xiaohongshu: {
    base: 'bg-[linear-gradient(145deg,#ff3b56_0%,#ff2442_55%,#e01533_100%)] text-white ring-1 ring-inset ring-white/22',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(255,36,66,0.52)]',
  },
  bilibili: {
    base: 'bg-[linear-gradient(145deg,#ff86aa_0%,#fb7299_55%,#e85580_100%)] text-white ring-1 ring-inset ring-white/22',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(251,114,153,0.52)]',
  },
  netease: {
    base: 'bg-[linear-gradient(145deg,#f0142f_0%,#d4001a_58%,#b30016_100%)] text-white ring-1 ring-inset ring-white/22',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(212,0,26,0.52)]',
  },
  doubao: {
    base: 'bg-[linear-gradient(145deg,#ffffff_0%,#f4f7ff_100%)] text-[#1E37FC] ring-1 ring-inset ring-slate-900/12',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(30,55,252,0.34)]',
  },
  weibo: {
    base: 'bg-[linear-gradient(145deg,#ff5a36_0%,#e6162d_56%,#c71024_100%)] text-white ring-1 ring-inset ring-white/22',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(230,22,45,0.48)]',
  },
  kuaishou: {
    base: 'bg-[linear-gradient(145deg,#ff7024_0%,#ff4906_56%,#e03a00_100%)] text-white ring-1 ring-inset ring-white/22',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(255,73,6,0.48)]',
  },
  toutiao: {
    base: 'bg-[linear-gradient(145deg,#ffffff_0%,#fff5f5_100%)] text-[#FF373C] ring-1 ring-inset ring-[#ff373c]/25',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(255,55,60,0.34)]',
  },
  jimeng: {
    base: 'bg-[linear-gradient(145deg,#181f33_0%,#0c111e_58%,#070a12_100%)] text-white ring-1 ring-inset ring-white/16',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(39,178,240,0.45)]',
  },
  twitter: {
    base: 'bg-[linear-gradient(145deg,#262a33_0%,#111318_56%,#050608_100%)] text-white ring-1 ring-inset ring-white/20',
    elevatedShadow: 'shadow-[0_8px_18px_-8px_rgba(15,23,42,0.72)]',
  },
}

function BrandGlyph({
  brand,
  svgClassName,
}: {
  brand: CanonicalBrandKey
  svgClassName: string
}) {
  const uid = useId()

  switch (brand) {
    case 'douyin':
      return (
        <svg
          viewBox="-1.6 -1.6 27.2 27.2"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path
            d={DOUYIN_NOTE_PATH}
            fill="#25F4EE"
            transform="translate(-1.25 -1.05)"
          />
          <path
            d={DOUYIN_NOTE_PATH}
            fill="#FE2C55"
            transform="translate(1.25 1.05)"
          />
          <path d={DOUYIN_NOTE_PATH} fill="#FFFFFF" />
        </svg>
      )

    case 'xiaohongshu':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path d={XIAOHONGSHU_WORDMARK_PATH} fill="currentColor" />
        </svg>
      )

    case 'bilibili':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path d={BILIBILI_TV_PATH} fill="currentColor" />
        </svg>
      )

    case 'netease':
      return (
        <svg
          viewBox="2.5 1.5 19 20"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path
            d={NETEASE_CLEF_PATH}
            fill="currentColor"
            fillRule="evenodd"
            clipRule="evenodd"
          />
        </svg>
      )

    case 'doubao':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          {DOUBAO_PATHS.map((p, idx) => (
            <path key={idx} d={p.d} fill={p.fill} />
          ))}
        </svg>
      )

    case 'weibo':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path d={WEIBO_PATH} fill="currentColor" />
        </svg>
      )

    case 'kuaishou':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path d={KUAISHOU_PATH} fill="currentColor" />
        </svg>
      )

    case 'toutiao':
      return (
        <svg
          viewBox="2 8 44 32"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path
            d={TOUTIAO_RIBBON_PATH}
            fill="#FF373C"
            fillRule="evenodd"
            clipRule="evenodd"
          />
        </svg>
      )

    case 'jimeng': {
      const grad1Id = `jimeng-g1-${uid}`
      const grad2Id = `jimeng-g2-${uid}`
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <defs>
            <linearGradient
              id={grad1Id}
              x1="3"
              y1="20"
              x2="21"
              y2="5"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0" stopColor="#27B2F0" />
              <stop offset="0.35" stopColor="#30F5FE" />
              <stop offset="0.65" stopColor="#F0FEFC" />
              <stop offset="0.86" stopColor="#FBC610" />
              <stop offset="1" stopColor="#FD9C22" />
            </linearGradient>
            <linearGradient
              id={grad2Id}
              x1="8"
              y1="22"
              x2="19"
              y2="14"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0" stopColor="#1C6FFF" />
              <stop offset="1" stopColor="#24B5EF" />
            </linearGradient>
          </defs>
          <path d={JIMENG_PRIMARY_PATH} fill={`url(#${grad1Id})`} />
          <path d={JIMENG_SECONDARY_PATH} fill={`url(#${grad2Id})`} />
        </svg>
      )
    }

    case 'twitter':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cn('shrink-0', svgClassName)}
        >
          <path d={X_TWITTER_PATH} fill="currentColor" />
        </svg>
      )
  }
}

export function PlatformLogo({
  platform,
  size = 'md',
  variant = 'tile',
  title,
  className,
}: PlatformLogoProps) {
  const brand = toCanonicalBrandKey(platform)
  const glyphClass = GLYPH_SIZE_CLASSES[brand][size]

  if (variant === 'glyph') {
    return (
      <span
        role={title ? 'img' : undefined}
        aria-label={title}
        aria-hidden={title ? undefined : true}
        className={cn('inline-flex shrink-0 items-center justify-center', className)}
      >
        <BrandGlyph brand={brand} svgClassName={glyphClass} />
      </span>
    )
  }

  const surface = TILE_SURFACE_CLASSES[brand]
  const hasShadow = size === 'md' || size === 'lg'

  return (
    <span
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      data-platform-logo={brand}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden select-none',
        TILE_SIZE_CLASSES[size],
        surface.base,
        hasShadow && surface.elevatedShadow,
        className,
      )}
    >
      <BrandGlyph brand={brand} svgClassName={glyphClass} />
    </span>
  )
}

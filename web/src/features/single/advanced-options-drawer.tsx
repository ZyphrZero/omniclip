import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Code2,
  Image as ImageIcon,
  MessageSquare,
  Music2,
  RotateCcw,
  Sparkles,
  Video,
  Zap,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type { VisibleAdvancedGroups } from '@/lib/platforms'
import type { AdvancedParseOptions } from '@/lib/types'
import { cn } from '@/lib/utils'

import { VIDEO_CODEC_OPTIONS, VIDEO_QUALITY_OPTIONS } from './types'

const AUTO_SENTINEL = '__auto__'

export interface JsonValidationStatus {
  valid: boolean
  empty: boolean
  error: string
}

export function validateJsonPayload(
  raw: string,
  expectObjectOnly = false,
): JsonValidationStatus {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: true, empty: true, error: '' }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object') {
      return {
        valid: false,
        empty: false,
        error: '需为合法的 JSON 对象或数组',
      }
    }
    if (expectObjectOnly && Array.isArray(parsed)) {
      return {
        valid: false,
        empty: false,
        error: 'window.__INITIAL_STATE__ 需为 JSON 对象 {...}',
      }
    }
    return { valid: true, empty: false, error: '' }
  } catch (err) {
    return {
      valid: false,
      empty: false,
      error: err instanceof Error ? err.message : 'JSON 语法解析失败',
    }
  }
}

interface AdvancedOptionsDrawerProps {
  options: AdvancedParseOptions
  visibleGroups: VisibleAdvancedGroups
  showAll: boolean
  hasActive: boolean
  offlineOpen: boolean
  onOfflineOpenChange: (open: boolean) => void
  onToggleShowAll: () => void
  onResetOptions: () => void
  onUpdateOption: <K extends keyof AdvancedParseOptions>(
    key: K,
    value: AdvancedParseOptions[K],
  ) => void
}

export function AdvancedOptionsDrawer({
  options,
  visibleGroups,
  showAll,
  hasActive,
  offlineOpen,
  onOfflineOpenChange,
  onToggleShowAll,
  onResetOptions,
  onUpdateOption,
}: AdvancedOptionsDrawerProps) {
  const initialStateCheck = validateJsonPayload(options.initial_state, true)
  const commentsDataCheck = validateJsonPayload(options.comments_data, false)
  const hasOfflinePayload = Boolean(
    options.initial_state.trim() || options.comments_data.trim(),
  )
  const hasOfflineError =
    (visibleGroups.offlineInitialState && !initialStateCheck.valid) ||
    (visibleGroups.offlineJson && !commentsDataCheck.valid)

  return (
    <div className="mt-4 border-t border-[var(--border-subtle)] pt-3.5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-0.5 text-xs text-[var(--text-secondary)]">
        <span>{visibleGroups.hintText}</span>
        <div className="flex items-center gap-2">
          {hasActive && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onResetOptions}
            >
              <RotateCcw className="size-3.5" />
              <span>重置参数</span>
            </Button>
          )}
          {visibleGroups.isScoped && (
            <Button
              type="button"
              variant="subtle"
              size="xs"
              onClick={onToggleShowAll}
            >
              {showAll ? '仅显示当前平台参数' : '显示全部平台参数'}
            </Button>
          )}
        </div>
      </div>

      {visibleGroups.visibleGroupCount > 0 && (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
          {visibleGroups.videoQuality && (
            <fieldset className="flex min-w-0 flex-col gap-3 rounded-[14px] border-0 bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-6.5 place-items-center rounded-[8px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <Video className="size-3.5" />
                </span>
                <span className="text-[0.86rem] font-bold text-[var(--text-primary)]">
                  视频画质与编码
                </span>
                <span className="ml-auto text-[0.7rem] text-[var(--text-muted)]">
                  B站 · 小红书 · 抖音 · X · 通用
                </span>
              </div>

              <div
                className={cn(
                  'grid gap-2.5',
                  visibleGroups.codec
                    ? 'grid-cols-1 sm:grid-cols-2'
                    : 'grid-cols-1',
                )}
              >
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="opt-quality">
                    期望画质 <code className="text-[0.72rem]">quality</code>
                  </Label>
                  <Select
                    value={options.quality || 'auto'}
                    onValueChange={(val) => onUpdateOption('quality', val)}
                  >
                    <SelectTrigger id="opt-quality">
                      <SelectValue placeholder="auto · 默认最高可用画质" />
                    </SelectTrigger>
                    <SelectContent>
                      {VIDEO_QUALITY_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {visibleGroups.codec && (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="opt-codec">
                      视频编码 <code className="text-[0.72rem]">codec</code>
                    </Label>
                    <Select
                      value={options.codec || AUTO_SENTINEL}
                      onValueChange={(val) =>
                        onUpdateOption(
                          'codec',
                          val === AUTO_SENTINEL ? '' : val,
                        )
                      }
                    >
                      <SelectTrigger id="opt-codec">
                        <SelectValue placeholder="编码: 自动" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={AUTO_SENTINEL}>编码: 自动</SelectItem>
                        {VIDEO_CODEC_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            </fieldset>
          )}

          {visibleGroups.bilibiliStream && (
            <fieldset className="flex min-w-0 flex-col gap-3 rounded-[14px] border-0 bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-6.5 place-items-center rounded-[8px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <Zap className="size-3.5" />
                </span>
                <span className="text-[0.86rem] font-bold text-[var(--text-primary)]">
                  哔哩哔哩流与分 P
                </span>
                <span className="ml-auto text-[0.7rem] text-[var(--text-muted)]">
                  哔哩哔哩
                </span>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="opt-stream-format">
                    流格式 <code className="text-[0.72rem]">format</code>
                  </Label>
                  <Select
                    value={options.format || 'auto'}
                    onValueChange={(val) => onUpdateOption('format', val)}
                  >
                    <SelectTrigger id="opt-stream-format">
                      <SelectValue placeholder="流格式: 自动" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">
                        流格式: 自动 (登录优先 DASH)
                      </SelectItem>
                      <SelectItem value="dash">
                        DASH (高画质音视频分离)
                      </SelectItem>
                      <SelectItem value="mp4">MP4 (单流直链)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="opt-bili-page">
                    B站分 P <code className="text-[0.72rem]">p</code>
                  </Label>
                  <Input
                    id="opt-bili-page"
                    type="number"
                    min={1}
                    placeholder="分P (p=1)"
                    value={options.p}
                    onChange={(e) => onUpdateOption('p', e.target.value)}
                  />
                </div>
              </div>
            </fieldset>
          )}

          {(visibleGroups.imageFormat || visibleGroups.xiaohongshuImage) && (
            <fieldset className="flex min-w-0 flex-col gap-3 rounded-[14px] border-0 bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-6.5 place-items-center rounded-[8px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <ImageIcon className="size-3.5" />
                </span>
                <span className="text-[0.86rem] font-bold text-[var(--text-primary)]">
                  图集格式与探测
                </span>
                <span className="ml-auto text-[0.7rem] text-[var(--text-muted)]">
                  抖音 · 小红书 · X
                </span>
              </div>

              {visibleGroups.imageFormat && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="opt-image-format">
                    图片格式 <code className="text-[0.72rem]">image_format</code>
                  </Label>
                  <Select
                    value={options.image_format || AUTO_SENTINEL}
                    onValueChange={(val) =>
                      onUpdateOption(
                        'image_format',
                        val === AUTO_SENTINEL ? '' : val,
                      )
                    }
                  >
                    <SelectTrigger id="opt-image-format">
                      <SelectValue placeholder="图格式: 自动 (默认 JPG)" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={AUTO_SENTINEL}>
                        图格式: 自动 (默认 JPG / 原图)
                      </SelectItem>
                      <SelectItem value="orig">原图 (orig · X 推荐)</SelectItem>
                      <SelectItem value="jpg">JPG</SelectItem>
                      <SelectItem value="png">PNG</SelectItem>
                      <SelectItem value="webp">WebP</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}

              {visibleGroups.xiaohongshuImage && (
                <label
                  htmlFor="opt-probe-size"
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-[12px] border px-3 py-2.5 transition-colors',
                    options.probe_size
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                      : 'border-transparent bg-[var(--bg-surface)] hover:border-[var(--accent-border)]',
                  )}
                >
                  <Switch
                    id="opt-probe-size"
                    checked={options.probe_size}
                    onCheckedChange={(checked) =>
                      onUpdateOption('probe_size', Boolean(checked))
                    }
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-[0.84rem] font-semibold text-[var(--text-primary)]">
                      探测主视频真实大小
                    </span>
                    <span className="text-[0.73rem] text-[var(--text-muted)]">
                      <code>probe_size=1</code>
                    </span>
                  </span>
                </label>
              )}
            </fieldset>
          )}

          {visibleGroups.comments && (
            <fieldset className="flex min-w-0 flex-col gap-3 rounded-[14px] border-0 bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-6.5 place-items-center rounded-[8px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <MessageSquare className="size-3.5" />
                </span>
                <span className="text-[0.86rem] font-bold text-[var(--text-primary)]">
                  评论提取
                </span>
                <span className="ml-auto text-[0.7rem] text-[var(--text-muted)]">
                  抖音 · 小红书 · X
                </span>
              </div>

              <label
                htmlFor="opt-include-comments"
                className={cn(
                  'flex cursor-pointer items-center gap-3 rounded-[12px] border px-3 py-2.5 transition-colors',
                  options.include_comments
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                    : 'border-transparent bg-[var(--bg-surface)] hover:border-[var(--accent-border)]',
                )}
              >
                <Switch
                  id="opt-include-comments"
                  checked={options.include_comments}
                  onCheckedChange={(checked) =>
                    onUpdateOption('include_comments', Boolean(checked))
                  }
                />
                <span className="flex min-w-0 flex-col">
                  <span className="text-[0.84rem] font-semibold text-[var(--text-primary)]">
                    提取评论与评论区图片 / 实况
                  </span>
                  <span className="text-[0.73rem] text-[var(--text-muted)]">
                    <code>include_comments=1</code> · 约需 15~55 秒
                  </span>
                </span>
              </label>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="opt-comment-pages">
                  评论最大翻页数{' '}
                  <code className="text-[0.72rem]">comment_max_pages</code>
                </Label>
                <Input
                  id="opt-comment-pages"
                  type="number"
                  min={1}
                  max={60}
                  placeholder="默认自动（可填 1~60）"
                  value={options.comment_max_pages}
                  onChange={(e) =>
                    onUpdateOption('comment_max_pages', e.target.value)
                  }
                />
              </div>
            </fieldset>
          )}

          {visibleGroups.neteaseAudio && (
            <fieldset className="flex min-w-0 flex-col gap-3 rounded-[14px] border-0 bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-6.5 place-items-center rounded-[8px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <Music2 className="size-3.5" />
                </span>
                <span className="text-[0.86rem] font-bold text-[var(--text-primary)]">
                  网易云音质
                </span>
                <span className="ml-auto text-[0.7rem] text-[var(--text-muted)]">
                  网易云音乐
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="opt-netease-level">
                  网易云音质档位 <code className="text-[0.72rem]">level</code>
                </Label>
                <Select
                  value={options.level || AUTO_SENTINEL}
                  onValueChange={(val) =>
                    onUpdateOption('level', val === AUTO_SENTINEL ? '' : val)
                  }
                >
                  <SelectTrigger id="opt-netease-level">
                    <SelectValue placeholder="默认 (exhigh 极高音质)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={AUTO_SENTINEL}>
                      默认 (exhigh 极高音质)
                    </SelectItem>
                    <SelectItem value="standard">
                      standard · 标准音质
                    </SelectItem>
                    <SelectItem value="exhigh">exhigh · 极高音质</SelectItem>
                    <SelectItem value="lossless">
                      lossless · 无损音质
                    </SelectItem>
                    <SelectItem value="hires">hires · Hi-Res 音质</SelectItem>
                    <SelectItem value="sky">sky · 沉浸环绕声</SelectItem>
                    <SelectItem value="jyeffect">
                      jyeffect · 高清环绕声
                    </SelectItem>
                    <SelectItem value="jymaster">
                      jymaster · 超清母带
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </fieldset>
          )}

          {visibleGroups.doubaoMode && (
            <fieldset className="flex min-w-0 flex-col gap-3 rounded-[14px] border-0 bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center gap-2">
                <span className="grid size-6.5 place-items-center rounded-[8px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <Sparkles className="size-3.5" />
                </span>
                <span className="text-[0.86rem] font-bold text-[var(--text-primary)]">
                  豆包 AI 模式
                </span>
                <span className="ml-auto text-[0.7rem] text-[var(--text-muted)]">
                  豆包 AI
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="opt-doubao-mode">
                  豆包解析模式 <code className="text-[0.72rem]">mode</code>
                </Label>
                <Select
                  value={options.mode || AUTO_SENTINEL}
                  onValueChange={(val) =>
                    onUpdateOption('mode', val === AUTO_SENTINEL ? '' : val)
                  }
                >
                  <SelectTrigger id="opt-doubao-mode">
                    <SelectValue placeholder="豆包 mode: 自动" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={AUTO_SENTINEL}>
                      豆包 mode: 自动
                    </SelectItem>
                    <SelectItem value="video">video (单视频)</SelectItem>
                    <SelectItem value="duihua">
                      duihua (对话图文视频)
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </fieldset>
          )}
        </div>
      )}

      {visibleGroups.offlineJson && (
        <Collapsible
          open={offlineOpen}
          onOpenChange={onOfflineOpenChange}
          className="mt-3.5 rounded-[14px] bg-[var(--bg-subtle)] px-3.5 py-3"
        >
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full cursor-pointer flex-wrap items-center gap-2 text-left text-[0.84rem] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <ChevronDown
                className={cn(
                  'size-4 transition-transform duration-200',
                  !offlineOpen && '-rotate-90',
                )}
              />
              <Code2 className="size-4 text-[var(--accent-text)]" />
              <span>离线预提取数据注入</span>
              <span className="text-xs font-normal text-[var(--text-muted)]">
                高级：小红书 <code>initial_state</code> / 评论{' '}
                <code>comments_data</code> JSON
              </span>
              {hasOfflineError ? (
                <Badge variant="danger" className="ml-auto">
                  JSON 语法有误
                </Badge>
              ) : hasOfflinePayload ? (
                <Badge variant="accent" className="ml-auto">
                  已填入载荷
                </Badge>
              ) : null}
            </button>
          </CollapsibleTrigger>

          <CollapsibleContent className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
            {visibleGroups.offlineInitialState && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="opt-initial-state">
                  客户端 <code>window.__INITIAL_STATE__</code>{' '}
                  JSON（小红书零笔记页请求离线直解）
                </Label>
                <Textarea
                  id="opt-initial-state"
                  rows={3}
                  spellCheck={false}
                  className={cn(
                    'font-mono text-xs',
                    !initialStateCheck.valid &&
                      'border-[var(--danger-border)] focus-visible:border-[var(--danger)]',
                  )}
                  placeholder="可选：粘贴 JSON 对象文本"
                  value={options.initial_state}
                  onChange={(e) =>
                    onUpdateOption('initial_state', e.target.value)
                  }
                />
                {!initialStateCheck.empty && (
                  <p
                    className={cn(
                      'flex items-center gap-1.5 text-xs',
                      initialStateCheck.valid
                        ? 'text-[var(--success)]'
                        : 'text-[var(--danger)]',
                    )}
                  >
                    {initialStateCheck.valid ? (
                      <>
                        <CheckCircle2 className="size-3.5 shrink-0" />
                        <span>JSON 对象语法校验通过</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="size-3.5 shrink-0" />
                        <span>JSON 格式错误：{initialStateCheck.error}</span>
                      </>
                    )}
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="opt-comments-data">
                离线评论载荷 <code>comments_data</code>{' '}
                JSON（抖音 / 小红书评论离线合并提取）
              </Label>
              <Textarea
                id="opt-comments-data"
                rows={3}
                spellCheck={false}
                className={cn(
                  'font-mono text-xs',
                  !commentsDataCheck.valid &&
                    'border-[var(--danger-border)] focus-visible:border-[var(--danger)]',
                )}
                placeholder="可选：粘贴评论 API 原始 JSON"
                value={options.comments_data}
                onChange={(e) =>
                  onUpdateOption('comments_data', e.target.value)
                }
              />
              {!commentsDataCheck.empty && (
                <p
                  className={cn(
                    'flex items-center gap-1.5 text-xs',
                    commentsDataCheck.valid
                      ? 'text-[var(--success)]'
                      : 'text-[var(--danger)]',
                  )}
                >
                  {commentsDataCheck.valid ? (
                    <>
                      <CheckCircle2 className="size-3.5 shrink-0" />
                      <span>评论 JSON 载荷语法校验通过</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="size-3.5 shrink-0" />
                      <span>JSON 格式错误：{commentsDataCheck.error}</span>
                    </>
                  )}
                </p>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  )
}

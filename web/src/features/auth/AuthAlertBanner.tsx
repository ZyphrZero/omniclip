import { KeyRound } from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useApp } from '@/lib/app-context'

export function AuthAlertBanner() {
  const { authRequired, openCredentialsModal } = useApp()

  if (!authRequired) {
    return null
  }

  return (
    <Alert variant="warning" className="mb-5">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-[var(--warning-soft)] text-[var(--warning)]">
          <KeyRound className="size-4.5" />
        </span>
        <div className="min-w-0 flex-1">
          <AlertTitle>当前服务端已启用 API Key 访问鉴权</AlertTitle>
          <AlertDescription className="mt-0.5">
            输入访问密钥后即可使用全部功能（仅保存在当前浏览器标签页会话中，关闭即自动销毁）。
          </AlertDescription>
        </div>
      </div>
      <Button
        type="button"
        variant="primary"
        size="sm"
        onClick={openCredentialsModal}
      >
        输入 API Key
      </Button>
    </Alert>
  )
}

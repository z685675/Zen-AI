import { AssistantMessageStatus, type Message } from '@renderer/types/newMessage'

const deliverable =
  /\b(?:pptx?|slides?|powerpoint|xlsx?|excel|spreadsheet|budget|checklist|docx?|word|report|pdf|poster|illustration|html|website|3d|cad|script|files?)\b|幻灯片|投影片|简报|簡報|表格|预算|預算|核[对對]表|方案文[档檔]|报告|報告|海[报報]|配[图圖]|插[图圖]|[网網][页頁]|[图圖][纸紙]|[脚腳]本|文件|檔案/iu
const action =
  /\b(?:create|make|generate|draft|build|design|export|compile|produce|prepare|write|organize|convert|download|edit|save|format|fill|open|visit)\b|生[成产產]|制作|製作|做[一个個份张張成]|起草|[写寫]|整理|制成|製成|[导導]出|[转轉][换換成]|[设設][计計]|保存|[绘繪]制|[编編][辑輯]|填[写寫]|打[开開]|[访訪][问問]|[浏瀏][览覽]/iu
const informational =
  /^(?:(?:please\s+|can you\s+|could you\s+)*)(?:translate\b|what\b|why\b|how (?:does|do|to|can)\b|explain\b|define\b|tell me about\b)|^(?:(?:[请請]|能否|能不能)?(?:[帮幫]我)?)\s*(?:翻[译譯]|[译譯]成|什么是|什麼是|何[謂谓]|解[釋释]|[为為][什甚][么麼]|如何|怎么|怎麼|[请請]教)|^(?:你好|您好|hi|hello|thanks|thank you)[!！.。?？\s]*$/iu
const declined =
  /(?:不需要|不用|不要|别|別|do not\s+|don't\s+|no need to\s+)[^。！？.!?\n]{0,20}(?:生成|制作|製作|做成|导出|導出|create|generate|make|export)/iu
const offer =
  /(?:可(?:以)?|建议|建議)[^。！？\n]{0,22}(?:做成|制成|製成|导出|導出|生成|制作|製作)|\b(?:can|could|ready to)\s+(?:create|generate|build|export|produce)\b/iu

export function getHandoffUserMessage(history: Message[], reply: Message): Message | undefined {
  const index = history.findIndex(({ id }) => id === reply.id)
  if (index === -1) return
  const preceding = history.slice(0, index)
  return (
    (reply.askId && preceding.find(({ id, role }) => id === reply.askId && role === 'user')) ||
    preceding.findLast(({ role }) => role === 'user')
  )
}

export function shouldRecommendAssistantHandoff(input: {
  ordinaryChat: boolean
  latest: boolean
  loading: boolean
  status: Message['status']
  request: string
  reply: string
}): boolean {
  const { ordinaryChat, latest, loading, status, request, reply } = input
  if (!ordinaryChat || !latest || loading || status !== AssistantMessageStatus.SUCCESS || !reply.trim()) return false
  const goal = request.trim()
  const explicitDelivery = goal
    .split(/[。！？.!?\n]/u)
    .some((sentence) => !informational.test(sentence.trim()) && deliverable.test(sentence) && action.test(sentence))
  if (declined.test(goal)) return false
  if (explicitDelivery) return true
  if (informational.test(goal) || goal.length < 5) return false
  if (deliverable.test(reply) && offer.test(reply) && reply.length >= 100) return true
  if (reply.length < 300) return false
  const headings = reply.match(/^#{1,6}\s+\S.+$/gm)?.length ?? 0
  const steps = reply.match(/^\s*(?:\d+[.)、]|[-*+]\s+)\s*\S.+$/gm)?.length ?? 0
  const rows = reply.match(/^\s*\|.+\|\s*$/gm)?.length ?? 0
  const script =
    /^```(?:python|py|javascript|js|typescript|ts|bash|sh|powershell|ps1|sql|html|css)\s*\n(?:[^\n]*\n){5,}?```/im
  return rows >= 5 || script.test(reply) || (headings >= 3 && steps >= 3) || steps >= 7
}

export type HandoffContext = {
  request: string
  reply: string
  recent: string[]
  attachments: string[]
}

function clip(text: string, limit: number, omission: string): string {
  if (text.length <= limit) return text
  const edge = Math.floor((limit - omission.length - 2) / 2)
  return `${text.slice(0, edge).replace(/[\uD800-\uDBFF]$/u, '')}\n${omission}\n${text.slice(-edge).replace(/^[\uDC00-\uDFFF]/u, '')}`
}

export function boundHandoffContext(context: HandoffContext, omission: string): HandoffContext {
  const request = clip(context.request, 10_000, omission)
  const reply = clip(context.reply, 18_000, omission)
  const attachmentText = context.attachments.join('\n')
  const recentText = context.recent
    .slice(-4)
    .map((turn) => clip(turn, 600, omission))
    .join('\n\n')
  return {
    request,
    reply,
    recent: recentText ? [recentText] : [],
    attachments: attachmentText ? [clip(attachmentText, 3_000, omission)] : []
  }
}

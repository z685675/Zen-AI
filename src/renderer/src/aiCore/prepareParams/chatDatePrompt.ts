export function chatDatePrompt(now = new Date()): string {
  return 'Current local date: ' + now.toLocaleDateString('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

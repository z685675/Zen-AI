// Retained until the session instruction and synthetic-message adapter moves to v2.
export default async function completionGuard() {
  const turnSystems = new Map()
  return {
    'chat.message': async ({ sessionID }, { message, parts }) => {
      if (message.system && turnSystems.size < 32) turnSystems.set(sessionID, message.system)
      if (
        !message.system &&
        parts.some((part) => part.type === 'text' && part.synthetic && /^<task id="ses_[\w-]+" state="(?:completed|error)">\s*<summary>Background task (?:completed|failed):/.test(part.text))
      ) {
        message.system = turnSystems.get(sessionID)
      }
    }
  }
}

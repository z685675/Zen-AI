export const isTodoWriteToolName = (name: unknown): boolean =>
  typeof name === 'string' && /(?:^|[_:./-])todowrite$/i.test(name)

export function isUnsupportedControlCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? -1
  return (
    (codePoint >= 0 && codePoint <= 8) ||
    codePoint === 11 ||
    codePoint === 12 ||
    (codePoint >= 14 && codePoint <= 31) ||
    codePoint === 127
  )
}

export function stripUnsupportedControlCharacters(value: string): string {
  return [...value].filter((character) => !isUnsupportedControlCharacter(character)).join('')
}

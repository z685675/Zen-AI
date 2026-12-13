export function inlineThree(html: string, bundle: string) {
  const marker = '<!--ZEN_THREE-->'
  if (html.split(marker).length !== 2 || !bundle.trim())
    throw new Error('Expected exactly one <!--ZEN_THREE--> placeholder and the local Three.js bundle')
  return html.replace(marker, () => '<script>' + bundle.replace(/<\/script/gi, '<\\/script') + '</script>')
}

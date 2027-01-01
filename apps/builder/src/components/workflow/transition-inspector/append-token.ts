/** `text` with `token` added at its end: a space between words, none after whitespace or an opening bracket or quote, none in an empty text. */
export function appendToken(text: string, token: string): string {
  if (text === "" || /[\s([{"'`]$/.test(text)) return `${text}${token}`;
  return `${text} ${token}`;
}

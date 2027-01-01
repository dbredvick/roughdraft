/**
 * Text from a document, made safe to print. A terminal acts on control
 * characters, so one in a comment could erase or rewrite what the command
 * says. They are shown as `\\x1b` and so on; line breaks and tabs stay.
 */
export function escapeTerminalControls(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are the point
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    (character) =>
      `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

/** Helpers for putting data into model prompts. Not a "use server" module. */

/** Removes anything shaped like a tag, so data can never close or open a prompt block. */
export function stripTags(text: string): string {
  return text.replace(/<\s*\/?\s*[A-Za-z_][^<>]*>/g, " ");
}

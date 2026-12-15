/**
 * An address without the slashes at its end, so a path can be added to it.
 * Counted from the end rather than matched with `/\/+$/`, which tries again
 * from every slash of a long run that does not end the text.
 */
export const withoutTrailingSlashes = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
};

/**
 * Stack Frames
 *
 * The frames of an Error's stack (the `at ...` lines), told apart from the header that holds its name and message. A log
 * line that carries a stack carries only the frames: the header repeats the message, which is logged on its own, bounded
 * and redacted, and a message of any length would push every frame out of a length bound that starts at the header.
 * Shared by the AI-failure rebuild in src/tools/intent-resolution.ts (OpenSpec change bound-ai-text-in-resolve-intent,
 * D4b) and by ConsoleLogger (GitHub issue #534).
 */

/**
 * A line break in the frames that is not followed by a frame: the start of any line after the header that is not an
 * indent of spaces or tabs and then `at ` (V8 indents with four spaces). One scan, no line array, and it stops at the
 * first such line; a trailing line break matches too, because the empty line after it is not a frame. It is not `\s`:
 * that also matches `\r`, U+2028, U+2029, U+FEFF and U+00A0, and a line that starts with one of them and then `at ...`
 * is not a frame. Only the start of a line is tested, so a frame may still end with `\r` (CRLF-terminated frames).
 */
const LINE_THAT_IS_NOT_A_FRAME = /\n(?![ \t]+at )/;

/**
 * The frames that follow `header` in `stack` (starting with their line break), or '' when they cannot be told apart
 * from the message with certainty: `stack` is not a string, does not begin with `header`, has text after the header on
 * the same line, or has a line after the header that is not a frame. One line that is not a frame voids all of them: a
 * stack can begin with the right header and hold, after it, text written for another message (a message shortened to
 * its first line after the stack was read, or a hand-written `Caused by:` line), so the lines around it cannot be
 * trusted either. The stack is never searched for an `at` line: a multi-line message can hold one of its own, and what
 * follows it is the message's tail, not frames.
 */
export function framesAfterHeader(stack: unknown, header: string): string {
  if (typeof stack !== 'string' || !stack.startsWith(header)) return '';
  const frames = stack.slice(header.length);
  if (frames !== '' && !frames.startsWith('\n')) return '';
  if (LINE_THAT_IS_NOT_A_FRAME.test(frames)) return '';
  return frames;
}

/**
 * The frames of an Error's stack, or '' when they cannot be told apart from the message with certainty. The header of a
 * stack is `${name}: ${message}` (just `name` when the message is empty), so the frames are known only when the stack
 * begins with exactly that header (see `framesAfterHeader`). Anything else gives no frames: a name, message or stack
 * that is not a string, or a stack that no longer begins with the Error's own name and message (an Error renamed or
 * re-messaged after its stack was first read; V8 formats the stack lazily, at that first read, so one changed before it
 * keeps its frames). What the shape test cannot exclude is a tail made entirely of frame-shaped lines, in a message
 * shortened after its stack was read: whoever writes it controls the shape, so it is the accepted residual (design D4b
 * "Residual, accepted (frame-shaped tail)") and the callers' length bound keeps it small.
 *
 * Reads `name`, `message` and `stack`, so it throws where one of them does (a revoked proxy, a throwing getter): a
 * caller that must not throw guards the call.
 */
export function errorStackFrames(error: Error): string {
  const { name, message, stack } = error;
  if (typeof name !== 'string' || typeof message !== 'string') return '';
  return framesAfterHeader(stack, message === '' ? name : `${name}: ${message}`);
}

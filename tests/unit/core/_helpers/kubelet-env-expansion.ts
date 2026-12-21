/**
 * What Kubernetes does to a container env `value` before the process gets it, ported from
 * kubernetes/third_party/forked/golang/expansion/expand.go so a test can say what the ingest worker would read
 * (GitHub issue #712). It works on bytes, as the Go code does: `$$` becomes `$`, `$(NAME)` becomes the value of NAME when
 * there is one (and stays as written when there is none), and a `$` before any other byte is written back with that byte.
 * That last branch is the one of Kubernetes 1.35 and earlier: it converts ONE byte to a character (`string(input[0])`),
 * so a `$` before a non-ASCII character comes out as broken text. From 1.36 it takes the whole character. An escaped
 * value never reaches the branch, so what a test says about one holds for both.
 */
export function kubeletExpand(
  value: string,
  variables: Record<string, string> = {}
): string {
  const input = Buffer.from(value, 'utf8');
  const out: Buffer[] = [];
  let checkpoint = 0;
  for (let cursor = 0; cursor < input.length; cursor++) {
    if (input[cursor] !== 0x24 /* $ */ || cursor + 1 >= input.length) continue;
    out.push(input.subarray(checkpoint, cursor));
    const next = input[cursor + 1];
    let advance = 1;
    if (next === 0x24) {
      out.push(Buffer.from('$'));
    } else if (next === 0x28 /* ( */) {
      const closer = input.indexOf(0x29 /* ) */, cursor + 2);
      if (closer === -1) {
        out.push(Buffer.from('$('));
      } else {
        const name = input.subarray(cursor + 2, closer).toString('utf8');
        out.push(
          Buffer.from(
            Object.hasOwn(variables, name) ? variables[name] : `$(${name})`,
            'utf8'
          )
        );
        advance = closer - cursor;
      }
    } else {
      out.push(Buffer.from(`$${String.fromCharCode(next)}`, 'utf8'));
    }
    cursor += advance;
    checkpoint = cursor + 1;
  }
  out.push(input.subarray(checkpoint));
  return Buffer.concat(out).toString('utf8');
}

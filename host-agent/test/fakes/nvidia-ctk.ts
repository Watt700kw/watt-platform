/** A fake of the GPU container toolkit's CLI: only `--version`. */

import { exit, fakeArgs, main, record, withState } from './world.ts';

const { dir, args } = fakeArgs();
record(dir, { tool: 'nvidia-ctk', args });

main(() =>
  withState(dir, (state) => {
    if (args[0] !== '--version') exit(2, '', 'unknown command\n');
    if (state.toolkit === null) exit(127, '', 'nvidia-ctk: not installed\n');
    exit(0, `container toolkit CLI version ${state.toolkit}\ncommit: 0000000\n`);
  }),
);

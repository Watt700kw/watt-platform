/** A fake of `tc`: every call is recorded; deleting a qdisc that is not there fails, as it does. */

import { exit, fakeArgs, main, record } from './world.ts';

const { dir, args } = fakeArgs();
record(dir, { tool: 'tc', args });
main(() => exit(args[0] === 'qdisc' && args[1] === 'del' ? 2 : 0));

/**
 * A fake of `iptables` and `ip6tables` (which one is the first argument after the state
 * directory): chains as lists of rules, with `-N`, `-F`, `-A`, `-I`, `-C` and `-n -L`.
 */

import { exit, fakeArgs, main, record, withState } from './world.ts';

const { dir, args: all } = fakeArgs();
const [family = 'iptables', ...raw] = all;
record(dir, { tool: family, args: raw });

main(() =>
  withState(dir, (state) => {
    const table = family === 'ip6tables' ? state.ip6tables : state.iptables;
    const args = raw[0] === '-w' ? raw.slice(2) : raw;
    const [op = '', chain = '', ...rest] = args[0] === '-n' ? args.slice(1) : args;
    const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((part, i) => part === b[i]);
    const mutating = op === '-N' || op === '-F' || op === '-A' || op === '-I';
    if (mutating && state.iptablesFails) exit(4, '', `${family}: Permission denied (you must be root)\n`);
    switch (op) {
      case '-L':
        exit(chain in table ? 0 : 1, '', chain in table ? '' : `${family}: No chain/target/match by that name.\n`);
        break;
      case '-N':
        if (chain in table) exit(1, '', `${family}: Chain already exists.\n`);
        table[chain] = [];
        exit(0);
        break;
      case '-F':
        if (!(chain in table)) exit(1, '', `${family}: No chain/target/match by that name.\n`);
        table[chain] = [];
        exit(0);
        break;
      case '-A':
        if (!(chain in table)) exit(1, '', `${family}: No chain/target/match by that name.\n`);
        table[chain]?.push(rest);
        exit(0);
        break;
      case '-I': {
        if (!(chain in table)) exit(1, '', `${family}: No chain/target/match by that name.\n`);
        const position = /^\d+$/.test(rest[0] ?? '') ? Number(rest[0]) : 1;
        const rule = /^\d+$/.test(rest[0] ?? '') ? rest.slice(1) : rest;
        table[chain]?.splice(position - 1, 0, rule);
        exit(0);
        break;
      }
      case '-S':
        if (!(chain in table)) exit(1, '', `${family}: No chain/target/match by that name.\n`);
        exit(0, [`-N ${chain}`, ...(table[chain] ?? []).map((rule) => `-A ${chain} ${rule.join(' ')}`)].join('\n') + '\n');
        break;
      case '-C':
        exit((table[chain] ?? []).some((rule) => same(rule, rest)) ? 0 : 1);
        break;
      default:
        exit(2, '', `${family}: unknown option ${op}\n`);
    }
  }),
);

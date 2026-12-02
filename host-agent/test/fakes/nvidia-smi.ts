/** A fake of the GPU driver's query tool: the queries the agent makes, from the shared state. */

import { exit, fakeArgs, main, record, withState, type FakeGpu } from './world.ts';

const { dir, args } = fakeArgs();
record(dir, { tool: 'nvidia-smi', args });

const FIELDS: Record<string, (gpu: FakeGpu) => string> = {
  index: (gpu) => String(gpu.index),
  uuid: (gpu) => gpu.uuid,
  name: (gpu) => gpu.name,
  'memory.total': (gpu) => String(gpu.memoryMib),
  'pci.bus_id': (gpu) => gpu.pci,
  driver_version: (gpu) => gpu.driver,
  'mig.mode.current': (gpu) => gpu.mig,
  'temperature.gpu': (gpu) => String(gpu.temperature),
  'utilization.gpu': (gpu) => String(gpu.utilization),
  'memory.used': (gpu) => String(gpu.memoryUsedMib),
  'ecc.errors.uncorrected.aggregate.total': (gpu) => (gpu.ecc === null ? '[N/A]' : String(gpu.ecc)),
};

main(() =>
  withState(dir, (state) => {
    if (state.smiFails) {
      exit(9, '', 'nvidia-smi has failed: the driver does not answer.\n');
    }
    const query = args.find((arg) => arg.startsWith('--query-gpu='));
    if (query !== undefined) {
      const fields = query.slice('--query-gpu='.length).split(',');
      const lines = state.gpus.map((gpu) =>
        fields
          .map((field) => {
            const read = FIELDS[field];
            if (read === undefined) exit(2, '', `Field "${field}" is not a valid field to query.\n`);
            return read(gpu);
          })
          .join(', '),
      );
      exit(0, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
    }
    if (args.some((arg) => arg.startsWith('--query-compute-apps='))) {
      exit(0, state.apps.map((app) => `${app.uuid}, ${String(app.pid)}\n`).join(''));
    }
    if (args.some((arg) => arg.startsWith('--query-remapped-rows='))) {
      exit(0, state.gpus.map((gpu) => `${gpu.uuid}, ${gpu.remapFailed ? 'Yes' : 'No'}\n`).join(''));
    }
    if (args.length === 0) {
      const driver = state.gpus[0]?.driver ?? '550.120';
      exit(0, `+-----------------------------------------------------------------------------------------+\n| nvidia-smi ${driver}              Driver Version: ${driver}      CUDA Version: ${state.cuda}     |\n+-----------------------------------------------------------------------------------------+\n`);
    }
    exit(2, '', 'unknown query\n');
  }),
);

import { defineTool } from '@pico-agent/core';
import { num, obj, opt, str } from '@pico-agent/core/schema';

/** The next time the local clock shows `hhmm` ("19:30"), today or tomorrow. */
function nextLocal(hhmm: string, now: Date): Date | undefined {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return undefined;
  const at = new Date(now);
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at;
}

export default defineTool({
  name: 'do_later',
  description:
    'Do something later: at that time you receive `what` as a message and act on it, such as turning a light off or ' +
    'reminding the household. Give inMinutes, or at as a local 24-hour time.',
  parameters: obj({
    what: str({ description: 'What to do then, as an instruction to yourself, for example "Turn off light.porch."' }),
    inMinutes: opt(num({ description: 'In how many minutes' })),
    at: opt(str({ description: 'A local time, "HH:MM" (24-hour), today or else tomorrow' })),
  }),
  // Scheduling is atomic with the tool's commit, so a crash cannot schedule twice; still, a rerun is not needed.
  replay: 'unsafe',
  async execute({ what, inMinutes, at }, api, context) {
    const when = at !== undefined ? nextLocal(at, new Date(api.now())) : inMinutes !== undefined ? new Date(api.now() + inMinutes * 60_000) : undefined;
    if (!when) return { output: [{ type: 'text', text: 'Give inMinutes, or at as "HH:MM".' }], isError: true };
    const scheduled = await api.schedule({ message: `Scheduled earlier: ${what}`, at: when }, context);
    return { output: [{ type: 'text', text: `Scheduled ${scheduled.id} for ${when.toLocaleString()}.` }] };
  },
});

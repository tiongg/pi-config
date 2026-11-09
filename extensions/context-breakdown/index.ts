import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { gatherBreakdown } from './context.service.ts';
import { breakdownText } from './context.text.ts';
import { ContextBreakdownView } from './context.view.ts';

export default function contextBreakdownExtension(pi: ExtensionAPI) {
  let lastRunPrompt: string | undefined;
  pi.on('session_start', () => {
    lastRunPrompt = undefined;
  });
  pi.on('turn_start', (_event, ctx) => {
    lastRunPrompt = ctx.getSystemPrompt();
  });

  pi.registerCommand('context', {
    description: 'Show a breakdown of the current context window',
    handler: async (_args, ctx) => {
      const breakdown = gatherBreakdown(pi, ctx, lastRunPrompt);
      if (ctx.mode !== 'tui') {
        ctx.ui.notify(breakdownText(breakdown), 'info');
        return;
      }
      await ctx.ui.custom<void>(
        (_tui, theme, _keybindings, done) =>
          new ContextBreakdownView(breakdown, theme, () => done()),
        {
          overlay: true,
          overlayOptions: { width: '70%', minWidth: 60, maxHeight: '90%' },
        },
      );
    },
  });
}

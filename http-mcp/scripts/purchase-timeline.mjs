import { pathToFileURL } from 'node:url';
import { formatTimeline, readLogTail } from '../src/ops/purchase-timeline.mjs';
export { purchaseTimeline, formatTimeline, readLogTail, MAX_TIMELINE_LOG_BYTES } from '../src/ops/purchase-timeline.mjs';

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv.length!==3){process.stderr.write('Usage: node scripts/purchase-timeline.mjs SERVER_LOG\n');process.exitCode=1;}
  else {
    const { text, truncated } = readLogTail(process.argv[2]);
    process.stdout.write(`${formatTimeline(text, { truncated })}\n`);
  }
}

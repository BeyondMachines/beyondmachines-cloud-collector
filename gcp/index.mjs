// Google Cloud Functions (2nd gen) HTTP entry point. Entry point: collect.
// Cloud Scheduler calls it weekly with an OIDC token; the function does
// not allow unauthenticated calls.
import { createLogger } from '../common/log.mjs';
import { logFailure } from '../common/run.mjs';
import { runGcp } from './collector.mjs';

export async function collect(req, res) {
  const logger = createLogger();
  try {
    const result = await runGcp({ env: process.env, logger });
    res.status(200).json(result);
  } catch (err) {
    const summary = logFailure(logger, err);
    res.status(500).json(summary);
  }
}

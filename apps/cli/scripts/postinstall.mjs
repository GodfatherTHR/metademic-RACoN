#!/usr/bin/env node
/* Install the per-user RACoN worker startup service after a global CLI install.
   Never fails the npm install: unsupported/headless environments get instructions. */
import { installService, serviceStatus } from '../service.mjs';

const skip = process.env.RACON_NO_AUTO_SERVICE === '1' || String(process.env.CI || '').toLowerCase() === 'true';
const globalInstall =
  String(process.env.npm_config_global || '').toLowerCase() === 'true' ||
  String(process.env.npm_config_location || '').toLowerCase() === 'global' ||
  process.env.RACON_INSTALL_SERVICE === '1';

if (!skip && globalInstall) {
  try {
    const before = await serviceStatus();
    if (before.installed && before.running) {
      console.log('RACoN worker startup service is already installed and running.');
    } else {
      const result = await installService();
      if (result.ok) console.log(`RACoN worker startup service: ${result.message}`);
      else console.warn(`RACoN worker startup service was not installed: ${result.message}`);
    }
    console.log('Next: run "racon-cli setup" to choose/import/download a serving model and start the worker, or "racon-cli login" to paste an API key.');
  } catch (error) {
    console.warn(`RACoN worker startup service setup skipped: ${error.message}`);
    console.warn('Run "racon-cli setup" after installation to finish (it can import a local .gguf too).');
  }
}

import { parentPort } from 'node:worker_threads';
import { ensureLarkCliConfigured } from './post-install-shared.js';

parentPort.postMessage(ensureLarkCliConfigured());

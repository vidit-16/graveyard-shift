import process from 'node:process';

export default {
  testRunner: 'vitest',
  plugins: [process.env.GS_DEMO_STRYKER_PLUGIN],
  vitest: { configFile: 'vitest.config.js' },
  coverageAnalysis: 'perTest',
  inPlace: true,
  concurrency: 1,
  reporters: ['json'],
  jsonReporter: { fileName: process.env.GS_STRYKER_REPORT },
  tempDirName: process.env.GS_STRYKER_TEMP_DIR,
};

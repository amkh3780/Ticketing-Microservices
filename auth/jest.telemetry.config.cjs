// Fast telemetry contracts run independently of the MongoDB integration setup.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/observability/__tests__/*.test.ts'],
};

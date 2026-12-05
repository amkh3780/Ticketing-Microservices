// Unit-test adapter only: no requests or credentials leave the test process.
export const stripe = {
  charges: {
    create: jest.fn().mockImplementation(async () => ({ id: "ch_unit_test" })),
  },
};

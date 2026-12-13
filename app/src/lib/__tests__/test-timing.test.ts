/**
 * Guards jest.setup.ts: async test helpers must outlast a slow, loaded machine.
 * With React Testing Library's 1 s default this fails; the suite was flaky at
 * 1 in 13 runs because of exactly that budget.
 */
import { waitFor } from '@testing-library/react-native';

it('waitFor tolerates work that takes longer than 1 s', async () => {
  let ready = false;
  setTimeout(() => {
    ready = true;
  }, 1_200);
  await waitFor(() => expect(ready).toBe(true));
});

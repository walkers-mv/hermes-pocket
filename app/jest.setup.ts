/**
 * Test timing budgets (flaky-test fix).
 *
 * React Testing Library's waitFor/findBy* give up after 1 s by default. Several
 * tests wait for real async work (the artifact library scan, AppProvider start-up,
 * useChat commands) that takes ~0.3 s on an idle machine but measured up to
 * 1.8 s with the box under load (other lanes compiling), which is how the suite
 * failed 1 time in 13. The work is not timer-based, so only CPU speed matters:
 * give it a budget that load can't exhaust. The per-test limit stays above it,
 * so a real failure still reports its assertion, not a bare jest timeout.
 */
import { configure } from '@testing-library/react-native';

configure({ asyncUtilTimeout: 5_000 });

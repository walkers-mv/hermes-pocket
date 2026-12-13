/** Imported first by the root layout: puts the JS fatal handler in place at bundle start. */
import { HermesCrash } from '../../../modules/hermes-crash';
import { installJsCrashHandler, type ErrorUtilsLike } from './handler';

installJsCrashHandler(HermesCrash, (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils);

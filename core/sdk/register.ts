// Resolve imports in the running service or its separately launched host driver.
// A component's own dependency tree must not create a second database or registry.
import {registerHooks} from 'node:module';

const sdk = new URL('../sdk.ts',import.meta.url).href;
const driver = new URL('../sdk-base.ts',import.meta.url).href;
registerHooks({
 resolve(specifier, context, next) {
  if (specifier === '@herald/sdk' || specifier === '#herald/sdk') return {url:sdk,shortCircuit:true};
  if (specifier === '@herald/sdk/driver') return {url:driver,shortCircuit:true};
  if (specifier === '@herald/sdk/tasks' || specifier === '@herald/sdk/messaging') {
   return {url:new URL('./'+specifier.slice('@herald/sdk/'.length)+'.ts',import.meta.url).href,shortCircuit:true};
  }
  return next(specifier,context);
 },
});

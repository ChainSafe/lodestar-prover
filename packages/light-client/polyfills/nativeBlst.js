// Browser stand-in for the `@lodestar/native/blst` exports that `@lodestar/state-transition/light-client` uses.
// The native addon cannot load in a browser, so the bundler aliases that import to this file.
import bls from "@chainsafe/bls";

export const PublicKey = {
  fromBytes: (bytes, validate) => bls.PublicKey.fromBytes(bytes, undefined, validate),
};

export const Signature = {
  fromBytes: (bytes, validate) => bls.Signature.fromBytes(bytes, undefined, validate),
};

export function fastAggregateVerify(message, publicKeys, signature) {
  return signature.verifyAggregate(publicKeys, message);
}

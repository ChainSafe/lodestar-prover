import {describe, expect, it} from "vitest";
import {ELBlock} from "../../../src/types.js";
import {bufferToHex} from "../../../src/utils/conversion.js";
import {computeELBlockHash} from "../../../src/utils/validation.js";
import mainnetPragueHeader from "../../fixtures/mainnet/block_header_prague.json" with {type: "json"};
import sepoliaAmsterdamHeader from "../../fixtures/sepolia/block_header_amsterdam.json" with {type: "json"};
import sepoliaLondonBlock from "../../fixtures/sepolia/eth_getBlock_with_contractCreation.json" with {type: "json"};
import sepoliaShanghaiBlock from "../../fixtures/sepolia/eth_getBlock_with_no_accessList.json" with {type: "json"};

const cases: {label: string; block: ELBlock}[] = [
  {label: "london", block: sepoliaLondonBlock.execution.block as unknown as ELBlock},
  {label: "shanghai", block: sepoliaShanghaiBlock.execution.block as unknown as ELBlock},
  {label: "prague", block: mainnetPragueHeader.block as unknown as ELBlock},
  {label: "amsterdam", block: sepoliaAmsterdamHeader.block as unknown as ELBlock},
];

describe("utils / computeELBlockHash", () => {
  for (const {label, block} of cases) {
    it(`should compute the block hash of a ${label} block`, () => {
      expect(bufferToHex(computeELBlockHash(block))).toBe(block.hash);
    });

    it(`should compute a different hash for a ${label} block with an altered field`, () => {
      expect(bufferToHex(computeELBlockHash({...block, timestamp: "0x1"}))).not.toBe(block.hash);
    });
  }

  it("should reject a block with a gap in the fork header fields", () => {
    const block = {...(mainnetPragueHeader.block as unknown as ELBlock), withdrawalsRoot: undefined};
    expect(() => computeELBlockHash(block)).toThrow();
  });
});

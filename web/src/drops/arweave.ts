/**
 * NFT drops' picture and metadata, stored permanently on Arweave through Irys: one upload of the
 * picture and one of the shared metadata JSON per creation, paid in SOL by the quote key (cents; on
 * devnet Irys's free devnet, whose files expire after about 60 days). Server only.
 */
import {Uploader} from "@irys/upload";
import {Solana} from "@irys/upload-solana";
import type {Keypair} from "@solana/web3.js";
import {base58Encode} from "@/lib/base58";

export interface NftMetadata {
  readonly name: string;
  readonly description: string;
  readonly attributes: readonly {trait_type: string; value: string}[];
}

async function irys(key: Keypair, rpc: string, devnet: boolean) {
  // Irys's Solana uploader takes the secret key in base58.
  const b = Uploader(Solana).withWallet(base58Encode(key.secretKey)).withRpc(rpc);
  return devnet ? b.devnet() : b;
}

/** Uploads the picture, then the metadata JSON naming it; answers both addresses. */
export async function uploadNft(args: {key: Keypair; rpc: string; devnet: boolean; image: Uint8Array; meta: NftMetadata}): Promise<{imageUri: string; metadataUri: string}> {
  const up = await irys(args.key, args.rpc, args.devnet);
  const image = Buffer.from(args.image);
  const json = (imageUri: string) =>
    Buffer.from(
      JSON.stringify({
        name: args.meta.name,
        description: args.meta.description,
        image: imageUri,
        attributes: args.meta.attributes,
        properties: {files: [{uri: imageUri, type: "image/webp"}], category: "image"},
      }),
    );
  // Fund once for both, with room: a few hundred bytes of JSON beside the picture.
  const need = await up.getPrice(image.length + 4_096);
  const have = await up.getBalance();
  if (have.lt(need)) await up.fund(need.minus(have).multipliedBy(1.2).integerValue());
  const gateway = args.devnet ? "https://devnet.irys.xyz" : "https://gateway.irys.xyz";
  const img = await up.upload(image, {tags: [{name: "Content-Type", value: "image/webp"}]});
  const imageUri = `${gateway}/${img.id}`;
  const meta = await up.upload(json(imageUri), {tags: [{name: "Content-Type", value: "application/json"}]});
  return {imageUri, metadataUri: `${gateway}/${meta.id}`};
}

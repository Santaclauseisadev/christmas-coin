import type {NextRequest} from "next/server";
import {validLatLng} from "@/drops/geo";
import {adminWallet, dropsContext, json} from "@/drops/http";
import {countryAt, searchPlaces} from "@/drops/places";

/** Admins only. GET ?q= finds places by name; GET ?lat=&lng= says which country a pin is in. */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  const p = request.nextUrl.searchParams;
  const q = p.get("q");
  if (q !== null) {
    if (q.trim().length < 2) return json({places: []});
    const places = await searchPlaces(q.trim());
    return places === null ? json({error: "Place search isn't answering. Tap the map instead."}, 503) : json({places});
  }
  const lat = Number(p.get("lat"));
  const lng = Number(p.get("lng"));
  if (p.get("lat") === null || p.get("lng") === null || !validLatLng(lat, lng)) return json({error: "Give lat and lng, or q."}, 400);
  const c = await countryAt(lat, lng);
  return c === null ? json({error: "The country of that spot couldn't be found. Try again."}, 503) : json(c);
}

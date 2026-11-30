// streetview.js — thin wrapper around google.maps.StreetViewService.getPanorama().

/**
 * Official Google coverage has 22-character pano ids and a "© Google" copyright.
 * User-contributed ("unofficial") photospheres have long ids (e.g. "AF1Qip…", "CIHM0og…")
 * and the uploader's name as copyright.
 */
export function isOfficialPano(panoId, copyright) {
  if (typeof panoId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(panoId)) return false;
  return copyright ? /google/i.test(copyright) : true;
}

/**
 * Returns lookup(lat, lng, radius, { officialOnly, outdoorOnly }) → Promise<pano|null>
 * pano = { panoId, lat, lng, panoDate, copyright, links:[heading…], official }
 * Throws on transient errors (rate limit etc.) so the caller can back off.
 */
export function createStreetViewLookup(svLib) {
  const svc = new svLib.StreetViewService();
  const SRC = svLib.StreetViewSource || { GOOGLE: 'google', DEFAULT: 'default', OUTDOOR: 'outdoor' };
  const PREF = svLib.StreetViewPreference || { NEAREST: 'nearest' };

  return async function lookup(lat, lng, radius, { officialOnly = true, outdoorOnly = false } = {}) {
    const sources = [officialOnly ? SRC.GOOGLE : SRC.DEFAULT];
    if (outdoorOnly) sources.push(SRC.OUTDOOR); // multiple sources = intersection
    try {
      const { data } = await svc.getPanorama({
        location: { lat, lng },
        radius,
        preference: PREF.NEAREST,
        sources,
      });
      const loc = data.location;
      return {
        panoId: loc.pano,
        lat: loc.latLng.lat(),
        lng: loc.latLng.lng(),
        panoDate: data.imageDate || null, // already "YYYY-MM"
        copyright: data.copyright || '',
        links: (data.links || []).map((l) => l.heading).filter(Number.isFinite),
        official: isOfficialPano(loc.pano, data.copyright),
      };
    } catch (err) {
      if (err?.code === 'ZERO_RESULTS') return null;
      throw err;
    }
  };
}

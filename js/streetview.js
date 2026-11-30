// streetview.js — thin wrapper around google.maps.StreetViewService.getPanorama().

/**
 * Official Google coverage has 22-character pano ids and a "© Google" copyright.
 * User-contributed ("unofficial") photospheres have long ids (e.g. "AF1Qip…", "CAoS…")
 * and the uploader's name as copyright.
 */
export function isOfficialPano(panoId, copyright) {
  if (typeof panoId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(panoId)) return false;
  return copyright ? /google/i.test(copyright) : true;
}

const ym = (d, utc) =>
  `${utc ? d.getUTCFullYear() : d.getFullYear()}-${String((utc ? d.getUTCMonth() : d.getMonth()) + 1).padStart(2, '0')}`;

/**
 * Older imagery at the same spot ("time machine"). The Maps JS API returns it in
 * `data.time` — an array of { pano, <minified key>: Date }. It is not part of the documented
 * API, so it is read defensively: if the shape is not recognised, null is returned and
 * date filtering falls back to the current panorama only.
 */
export function parseHistory(data) {
  const t = data?.time;
  if (!Array.isArray(t) || !t.length) return null;
  const raw = [];
  for (const e of t) {
    if (!e || typeof e.pano !== 'string') continue;
    const d = Object.values(e).find((v) => v instanceof Date && !Number.isNaN(v.getTime()));
    if (d) raw.push({ panoId: e.pano, d });
  }
  if (!raw.length) return null;
  // Local vs UTC month: calibrate against the current panorama's documented imageDate.
  const cur = raw.find((e) => e.panoId === data.location?.pano);
  const utc = Boolean(cur && data.imageDate && ym(cur.d, true) === data.imageDate && ym(cur.d, false) !== data.imageDate);
  return raw.map((e) => ({ panoId: e.panoId, date: ym(e.d, utc) }));
}

function toPano(data) {
  const loc = data.location;
  return {
    panoId: loc.pano,
    lat: loc.latLng.lat(),
    lng: loc.latLng.lng(),
    panoDate: data.imageDate || null, // already "YYYY-MM"
    copyright: data.copyright || '',
    links: (data.links || []).map((l) => l.heading).filter(Number.isFinite),
    official: isOfficialPano(loc.pano, data.copyright),
    history: parseHistory(data),
  };
}

/**
 * lookup(lat, lng, radius, { officialOnly, outdoorOnly }) → Promise<pano|null>
 * lookupById(panoId) → Promise<pano|null>
 * Both throw on transient errors (rate limit etc.) so the caller can back off.
 */
export function createStreetView(svLib) {
  const svc = new svLib.StreetViewService();
  const SRC = svLib.StreetViewSource || { GOOGLE: 'google', DEFAULT: 'default', OUTDOOR: 'outdoor' };
  const PREF = svLib.StreetViewPreference || { NEAREST: 'nearest' };

  const run = async (req) => {
    try {
      const { data } = await svc.getPanorama(req);
      return toPano(data);
    } catch (err) {
      if (err?.code === 'ZERO_RESULTS') return null;
      throw err;
    }
  };

  return {
    lookup(lat, lng, radius, { officialOnly = true, outdoorOnly = false } = {}) {
      const sources = [officialOnly ? SRC.GOOGLE : SRC.DEFAULT];
      if (outdoorOnly) sources.push(SRC.OUTDOOR); // multiple sources = intersection
      return run({ location: { lat, lng }, radius, preference: PREF.NEAREST, sources });
    },
    lookupById(panoId) {
      return run({ pano: panoId });
    },
  };
}

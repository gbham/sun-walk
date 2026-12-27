const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const MS_PER_DAY = 86_400_000;
const UNIX_EPOCH_JULIAN_DAY = 2440587.5;
const J2000_JULIAN_DAY = 2451545.0;

export interface SolarPosition {
  /** Compass bearing in degrees clockwise from true North [0, 360). */
  azimuthDeg: number;
  /** Solar elevation angle above the geometric horizon in degrees. */
  elevationDeg: number;
}

/**
 * Computes topocentric solar azimuth and elevation using the NOAA/Meeus
 * low-precision solar coordinates algorithm (~0.01 deg accuracy).
 */
export function computeSolarPosition(
  timestampMs: number,
  latDeg: number,
  lonDeg: number,
): SolarPosition {
  const jd = timestampMs / MS_PER_DAY + UNIX_EPOCH_JULIAN_DAY;
  const jc = (jd - J2000_JULIAN_DAY) / 36525;

  const meanLongDeg = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360;
  const meanAnomalyDeg = 357.52911 + jc * (35999.05029 - 0.0001537 * jc);
  const meanAnomalyRad = meanAnomalyDeg * DEG_TO_RAD;

  const eccent = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc);
  const sunEqOfCtr =
    Math.sin(meanAnomalyRad) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
    Math.sin(2 * meanAnomalyRad) * (0.019993 - 0.000101 * jc) +
    Math.sin(3 * meanAnomalyRad) * 0.000289;

  const sunTrueLongDeg = meanLongDeg + sunEqOfCtr;
  const omegaDeg = 125.04 - 1934.136 * jc;
  const sunAppLongRad =
    (sunTrueLongDeg - 0.00569 - 0.00478 * Math.sin(omegaDeg * DEG_TO_RAD)) *
    DEG_TO_RAD;

  const meanObliqDeg =
    23 +
    (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60;
  const obliqCorrRad =
    (meanObliqDeg + 0.00256 * Math.cos(omegaDeg * DEG_TO_RAD)) * DEG_TO_RAD;

  const sinDecl = Math.sin(obliqCorrRad) * Math.sin(sunAppLongRad);
  const declRad = Math.asin(sinDecl);

  const varY = Math.tan(obliqCorrRad / 2) ** 2;
  const meanLongRad = meanLongDeg * DEG_TO_RAD;
  const eqOfTimeMin =
    4 *
    RAD_TO_DEG *
    (varY * Math.sin(2 * meanLongRad) -
      2 * eccent * Math.sin(meanAnomalyRad) +
      4 * eccent * varY * Math.sin(meanAnomalyRad) * Math.cos(2 * meanLongRad) -
      0.5 * varY * varY * Math.sin(4 * meanLongRad) -
      1.25 * eccent * eccent * Math.sin(2 * meanAnomalyRad));

  const utcMinutes =
    (((timestampMs % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / 60_000;
  const trueSolarTimeMin = (utcMinutes + eqOfTimeMin + 4 * lonDeg + 1440) % 1440;
  const hourAngleDeg =
    trueSolarTimeMin / 4 < 0
      ? trueSolarTimeMin / 4 + 180
      : trueSolarTimeMin / 4 - 180;
  const hourAngleRad = hourAngleDeg * DEG_TO_RAD;

  const latRad = latDeg * DEG_TO_RAD;
  const cosZenith = Math.max(
    -1,
    Math.min(
      1,
      Math.sin(latRad) * Math.sin(declRad) +
        Math.cos(latRad) * Math.cos(declRad) * Math.cos(hourAngleRad),
    ),
  );
  const zenithRad = Math.acos(cosZenith);
  const elevationDeg = 90 - zenithRad * RAD_TO_DEG;

  const denom = Math.cos(latRad) * Math.sin(zenithRad);
  let azimuthDeg: number;
  if (Math.abs(denom) < 1e-10) {
    azimuthDeg = 180;
  } else {
    const cosAz = Math.max(
      -1,
      Math.min(
        1,
        (Math.sin(latRad) * cosZenith - Math.sin(declRad)) / denom,
      ),
    );
    const azFromNorth = Math.acos(cosAz) * RAD_TO_DEG;
    azimuthDeg =
      hourAngleDeg > 0 ? (azFromNorth + 180) % 360 : (540 - azFromNorth) % 360;
  }

  return { azimuthDeg, elevationDeg };
}

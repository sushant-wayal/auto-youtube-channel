/**
 * Music and Branding Asset Utilities
 * Handles background music selection and branding asset retrieval
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const assetsDir = path.join(__dirname, '../../assets');

/**
 * Pick a background music track deterministically by videoId (rotates across bundled mp3 tracks).
 */
export function pickBackgroundTrack(videoId?: string): string {
  const musicDir = path.join(assetsDir, 'music');

  if (!fs.existsSync(musicDir)) {
    throw new Error(
      `Music directory not found: ${musicDir}\n` +
      'Please create assets/music and add some copyright-free .mp3 tracks.'
    );
  }

  const mp3Files = fs
    .readdirSync(musicDir)
    .filter(file => file.toLowerCase().endsWith('.mp3'))
    .sort();

  if (mp3Files.length === 0) {
    throw new Error(
      `No .mp3 files found in ${musicDir}\n` +
      'Please add some copyright-free music tracks to assets/music/'
    );
  }

  const index = videoId
    ? crypto.createHash('sha256').update(videoId).digest()[0] % mp3Files.length
    : 0;
  const selectedTrack = mp3Files[index];
  const trackPath = path.join(musicDir, selectedTrack);

  console.error(`🎵 Selected background track (${index + 1}/${mp3Files.length}): ${selectedTrack}`);
  return trackPath;
}

export interface BrandingAssets {
  logo?: string;
  intro?: string;
  outro?: string;
}

/**
 * Get available branding assets (logo, intro, outro)
 * @returns Object containing paths to available branding assets
 */
export function getBrandingAssets(): BrandingAssets {
  const brandingDir = path.join(assetsDir, 'branding');
  const assets: BrandingAssets = {};

  // Check for logo.png
  const logoPath = path.join(brandingDir, 'logo.png');
  if (fs.existsSync(logoPath)) {
    assets.logo = logoPath;
    console.error('🎨 Found branding asset: logo.png');
  }

  // Check for intro.mp4
  const introPath = path.join(brandingDir, 'intro.mp4');
  if (fs.existsSync(introPath)) {
    assets.intro = introPath;
    console.error('🎨 Found branding asset: intro.mp4');
  }

  // Check for outro.mp4
  const outroPath = path.join(brandingDir, 'outro.mp4');
  if (fs.existsSync(outroPath)) {
    assets.outro = outroPath;
    console.error('🎨 Found branding asset: outro.mp4');
  }

  const assetCount = Object.keys(assets).length;
  if (assetCount === 0) {
    console.error('⚠️  No branding assets found in assets/branding/');
  } else {
    console.error(`✅ Found ${assetCount} branding asset(s)`);
  }

  return assets;
}

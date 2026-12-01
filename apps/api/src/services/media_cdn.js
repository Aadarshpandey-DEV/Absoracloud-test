// ── Media Storage CDN Shards Service ──
// Multi-provider media CDN pool: Cloudinary + ImageKit
// Automatic upload failover and direct CDN link generation

import crypto from 'crypto';

/**
 * Strips optional data URI prefix and whitespace from base64 strings.
 */
export function normalizeBase64Content(input) {
  const raw = String(input || '').trim();
  const stripped = raw.replace(/^data:[^;]+;base64,/i, '');
  return stripped.replace(/\s+/g, '');
}

export function cloudinaryResourceTypeForMime(mimeType) {
  const mime = String(mimeType || '').toLowerCase();
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  return 'raw';
}

// ── Upload to Cloudinary ──
async function uploadToCloudinary(base64Content, filename, mimeType) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey    = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error('Cloudinary credentials missing');
  }

  const cleanBase64 = normalizeBase64Content(base64Content);
  const timestamp = Math.floor(Date.now() / 1000);
  const cleanName = filename.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
  const publicId  = `absora_${Date.now()}_${cleanName}`;

  // Signature: SHA1 of sorted parameters + apiSecret
  const stringToSign = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash('sha1').update(stringToSign).digest('hex');

  const formData = new FormData();
  formData.append('file', `data:${mimeType};base64,${cleanBase64}`);
  formData.append('api_key', apiKey);
  formData.append('timestamp', String(timestamp));
  formData.append('public_id', publicId);
  formData.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/auto/upload`, {
    method: 'POST',
    body: formData,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Cloudinary returned non-JSON response (HTTP ${res.status})`);
  }

  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `Cloudinary upload failed (${res.status})`);
  }

  return {
    provider: 'cloudinary',
    url: data.secure_url || data.url,
    size: data.bytes,
    format: data.format,
    assetId: data.public_id,
  };
}

// ── Upload to ImageKit ──
async function uploadToImageKit(base64Content, filename) {
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
  const urlEndpoint = (process.env.IMAGEKIT_URL_ENDPOINT || '').replace(/\/+$/, '');

  if (!privateKey) throw new Error('ImageKit credentials missing');

  const cleanBase64 = normalizeBase64Content(base64Content);
  const formData = new FormData();
  formData.append('file', cleanBase64);
  formData.append('fileName', filename);
  formData.append('useUniqueFileName', 'true');

  const authHeader = `Basic ${Buffer.from(`${privateKey}:`).toString('base64')}`;

  const res = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
    method: 'POST',
    headers: { 'Authorization': authHeader },
    body: formData,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`ImageKit returned non-JSON response (HTTP ${res.status})`);
  }

  if (!res.ok || data.message) {
    throw new Error(data.message || `ImageKit upload failed (${res.status})`);
  }

  const finalUrl = data.url || (urlEndpoint && data.name ? `${urlEndpoint}/${data.name}` : null);
  if (!finalUrl) {
    throw new Error('ImageKit upload succeeded but returned no URL (set IMAGEKIT_URL_ENDPOINT)');
  }

  return {
    provider: 'imagekit',
    url: finalUrl,
    size: data.size,
    assetId: data.fileId,
  };
}

// ── Multi-Provider Media CDN Upload ──
export async function uploadMediaToCloudPool(base64Content, filename, mimeType) {
  const providers = [
    { name: 'cloudinary', fn: () => uploadToCloudinary(base64Content, filename, mimeType) },
    { name: 'imagekit',   fn: () => uploadToImageKit(base64Content, filename) },
  ];

  for (const prov of providers) {
    try {
      const res = await prov.fn();
      return res;
    } catch (err) {
      console.warn(`[MediaCDN] Provider ${prov.name} upload failed:`, err.message);
    }
  }

  return null;
}

// Delete the remote binary before removing its metadata, preventing paid CDN orphans.
export async function deleteMediaFromCloudPool(provider, assetId, mimeType) {
  if (provider === 'cloudinary') {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) throw new Error('Cloudinary credentials missing');
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHash('sha1').update(`public_id=${assetId}&timestamp=${timestamp}${apiSecret}`).digest('hex');
    const formData = new FormData();
    formData.append('public_id', assetId);
    formData.append('timestamp', String(timestamp));
    formData.append('api_key', apiKey);
    formData.append('signature', signature);
    const resourceType = cloudinaryResourceTypeForMime(mimeType);
    const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${resourceType}/destroy`, { method: 'POST', body: formData });
    const text = await response.text();
    let data = {};
    try { data = JSON.parse(text); } catch {
      if (!response.ok) throw new Error(`Cloudinary delete failed (HTTP ${response.status})`);
    }
    if (!response.ok || (data.result && !['ok', 'not found'].includes(data.result))) {
      throw new Error(data.error?.message || 'Cloudinary delete failed');
    }
    return;
  }
  if (provider === 'imagekit') {
    const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
    if (!privateKey) throw new Error('ImageKit credentials missing');
    const response = await fetch(`https://api.imagekit.io/v1/files/${encodeURIComponent(assetId)}`, {
      method: 'DELETE', headers: { Authorization: `Basic ${Buffer.from(`${privateKey}:`).toString('base64')}` },
    });
    if (!response.ok && response.status !== 404) throw new Error(`ImageKit delete failed (${response.status})`);
    return;
  }
  throw new Error('Unsupported media CDN provider');
}

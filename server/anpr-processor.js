// ANPR Processing Module
// Supports:
//  1) Cloud ANPR API (PlateRecognizer) when PLATERECOGNIZER_API_KEY is set
//  2) Local OpenALPR when enabled
//  3) Built-in Offline Tesseract.js OCR Engine (@tesseract.js-data/eng) for all live cameras

import axios from 'axios';
import FormData from 'form-data';
import { createWorker } from 'tesseract.js';
import engData from '@tesseract.js-data/eng';
import { spawnSync } from 'child_process';
import ffmpegStreamService from './ffmpeg-stream-service.js';

const INDIAN_STATE_CODES = new Set([
  'AP', 'AR', 'AS', 'BR', 'CG', 'CH', 'DD', 'DL', 'DN', 'GA',
  'GJ', 'HP', 'HR', 'JH', 'JK', 'KA', 'KL', 'LA', 'LD', 'MH',
  'ML', 'MN', 'MP', 'MZ', 'NL', 'OD', 'OR', 'PB', 'PY', 'RJ',
  'SK', 'TG', 'TN', 'TR', 'TS', 'UK', 'UP', 'WB',
]);

const MOCK_PLATES = new Set([
  'KA05AB1234', 'MH02CD5678', 'DL01EF9012', 'TN09GH3456', 'GJ06IJ7890', 'MH12AB1234',
]);

const CHAR_TO_LETTER = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '8': 'B', '6': 'G', '4': 'A' };
const CHAR_TO_DIGIT = { O: '0', Q: '0', D: '0', I: '1', L: '1', Z: '2', S: '5', G: '6', B: '8', A: '4', T: '7' };

function toLetters(str) {
  return str.replace(/[0-9]/g, (ch) => CHAR_TO_LETTER[ch] || ch);
}

function toDigits(str) {
  return str.replace(/[A-Z]/g, (ch) => CHAR_TO_DIGIT[ch] || ch);
}

class ANPRProcessor {
  constructor() {
    this.config = {
      localEnabled: false,
      localUrl: 'http://localhost:8080',
      cloudEnabled: true,
      cloudUrl: 'https://api.platerecognizer.com/v1/plate-reader/',
      apiKey: process.env.PLATERECOGNIZER_API_KEY || '',
      offlineOcrEnabled: true,
      mockEnabled: false,
      minConfidence: 0.7,
      region: 'in',
    };

    this.worker = null;
    this.workerPromise = null;
    this.ocrQueue = Promise.resolve();
    this.pendingOcrCount = 0;
  }

  /**
   * Lazy-initialize persistent offline Tesseract worker using bundled @tesseract.js-data/eng
   */
  async getOfflineWorker() {
    if (this.worker) return this.worker;
    if (!this.workerPromise) {
      this.workerPromise = (async () => {
        const w = await createWorker('eng', 1, {
          langPath: engData.langPath,
          gzip: Boolean(engData.gzip),
          cacheMethod: 'none',
          errorHandler: () => {},
        });
        await w.setParameters({
          tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ',
          tessedit_pageseg_mode: '11', // Sparse text - ideal for vehicle number plates anywhere in scene
        });
        this.worker = w;
        console.log(`🔍 [ANPR] Offline Tesseract engine initialized (${engData.langPath})`);
        return w;
      })().catch((err) => {
        this.workerPromise = null;
        throw err;
      });
    }
    return this.workerPromise;
  }

  /**
   * Convert any input image (Buffer or data URL/base64) to a JPEG/PNG Buffer
   */
  toImageBuffer(imageData) {
    if (Buffer.isBuffer(imageData)) return imageData;
    if (typeof imageData === 'string') {
      const stripped = imageData.replace(/^data:image\/\w+;base64,/, '');
      return Buffer.from(stripped, 'base64');
    }
    return null;
  }

  /**
   * Optionally use FFmpeg to enhance grayscale contrast & generate a focused crop variant
   */
  preprocessWithFfmpeg(imageBuffer, filterGraph) {
    try {
      const ffmpegBin = ffmpegStreamService.getFfmpegPath();
      if (!ffmpegBin || !imageBuffer || imageBuffer.length < 100) return null;

      const res = spawnSync(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-f', 'image2pipe',
          '-i', 'pipe:0',
          '-vf', filterGraph,
          '-vframes', '1',
          '-f', 'image2pipe',
          '-vcodec', 'mjpeg',
          '-q:v', '2',
          'pipe:1',
        ],
        {
          input: imageBuffer,
          timeout: 3000,
          maxBuffer: 8 * 1024 * 1024,
        }
      );

      if (res.status === 0 && res.stdout && res.stdout.length > 100) {
        return res.stdout;
      }
    } catch {}
    return null;
  }

  /**
   * Try normalizing a 8-11 character uppercase alphanumeric string into a valid Indian RTO plate.
   */
  tryNormalizeIndianPlate(rawCandidate) {
    const token = String(rawCandidate || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    if (token.length < 8 || token.length > 11) return null;

    // 1. Check BH series (e.g. 22BH1234AA)
    const bhHead = toDigits(token.slice(0, 2));
    const bhTag = toLetters(token.slice(2, 4));
    if (bhTag === 'BH' && /^\d{2}$/.test(bhHead) && token.length >= 9 && token.length <= 10) {
      const midDigits = toDigits(token.slice(4, 8));
      const tailLetters = toLetters(token.slice(8));
      const candidate = `${bhHead}BH${midDigits}${tailLetters}`;
      if (/^\d{2}BH\d{4}[A-Z]{1,2}$/.test(candidate) && !MOCK_PLATES.has(candidate)) {
        return candidate;
      }
    }

    // 2. Standard Indian RTO plate: [STATE 2L][RTO 2D][SERIES 1..3L][NUMBER 4D]
    const state = toLetters(token.slice(0, 2));
    if (!INDIAN_STATE_CODES.has(state)) return null;

    const rto = toDigits(token.slice(2, 4));
    if (!/^\d{2}$/.test(rto)) return null;

    const rest = token.slice(4);
    if (rest.length < 5 || rest.length > 7) return null;

    const numPart = toDigits(rest.slice(-4));
    if (!/^\d{4}$/.test(numPart)) return null;

    const seriesPart = toLetters(rest.slice(0, -4));
    if (!/^[A-Z]{1,3}$/.test(seriesPart)) return null;

    const normalized = `${state}${rto}${seriesPart}${numPart}`;
    if (MOCK_PLATES.has(normalized)) return null;
    return normalized;
  }

  /**
   * Extract valid vehicle number plates from raw OCR text (handles single-line and 2-line plates).
   */
  extractPlatesFromOcrText(rawText) {
    if (!rawText) return [];

    // Strip common camera OSD timestamps & overlays before scanning
    const cleanedText = String(rawText)
      .toUpperCase()
      .replace(/\b20\d{2}[-/:]\d{1,2}[-/:]\d{1,2}\b/g, ' ')
      .replace(/\b\d{1,2}[-/:]\d{1,2}[-/:]20\d{2}\b/g, ' ')
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
      .replace(/\b(?:CAMERA|CAM\d*|CH\d+|LIVE|FPS|MAIN|SUB)\b/g, ' ');

    const lines = cleanedText
      .split(/\r?\n/)
      .map((l) => l.replace(/[^A-Z0-9\s]/g, ' ').trim())
      .filter(Boolean);

    const candidates = new Set();

    // Scan individual lines (sliding window over compact alphanumeric line and whitespace-joined tokens)
    for (let i = 0; i < lines.length; i++) {
      const compactLine = lines[i].replace(/\s+/g, '');
      const lineSources = [compactLine];
      if (i + 1 < lines.length) {
        lineSources.push(compactLine + lines[i + 1].replace(/\s+/g, ''));
      }

      // Token combinations within a line (up to 4 adjacent tokens)
      const tokens = lines[i].split(/\s+/).filter(Boolean);
      for (let t = 0; t < tokens.length; t++) {
        let combined = '';
        for (let span = 0; span < 4 && t + span < tokens.length; span++) {
          combined += tokens[t + span];
          if (combined.length >= 8 && combined.length <= 11) {
            lineSources.push(combined);
          }
        }
      }

      for (const src of lineSources) {
        if (src.length < 8) continue;
        if (src.length <= 11) {
          const hit = this.tryNormalizeIndianPlate(src);
          if (hit) candidates.add(hit);
        } else {
          for (let len = 8; len <= 10; len++) {
            for (let start = 0; start <= src.length - len; start++) {
              const hit = this.tryNormalizeIndianPlate(src.slice(start, start + len));
              if (hit) candidates.add(hit);
            }
          }
        }
      }
    }

    return Array.from(candidates);
  }

  /**
   * Process image and detect license plates
   * @param {Buffer|string} imageData - Image buffer or base64 string
   * @param {string} cameraId - Camera identifier
   * @returns {Promise<Object>} Detection result
   */
  async detectPlate(imageData, cameraId) {
    try {
      if (this.config.mockEnabled) {
        return this.mockDetection(cameraId);
      }

      if (this.config.cloudEnabled && this.config.apiKey) {
        try {
          const cloudRes = await this.cloudDetection(imageData);
          if (cloudRes?.plates?.length > 0) {
            return { ...cloudRes, engine: 'cloud_platerecognizer' };
          }
        } catch (cloudErr) {
          console.warn('[ANPR] Cloud detection fallback to offline OCR:', cloudErr.message);
        }
      }

      if (this.config.localEnabled) {
        try {
          const alprRes = await this.localDetection(imageData);
          if (alprRes?.plates?.length > 0) {
            return { ...alprRes, engine: 'local_openalpr' };
          }
        } catch {}
      }

      if (this.config.offlineOcrEnabled) {
        return await this.offlineOcrDetection(imageData, cameraId);
      }

      return {
        success: true,
        plates: [],
        engine: 'none',
        message: 'ANPR disabled',
      };
    } catch (error) {
      console.error('ANPR detection error:', error.message);
      return {
        success: false,
        error: error.message,
        plates: [],
      };
    }
  }

  /**
   * Offline ANPR using bundled Tesseract.js + optional FFmpeg contrast preprocessing
   */
  async offlineOcrDetection(imageData, cameraId) {
    const rawBuffer = this.toImageBuffer(imageData);
    if (!rawBuffer || rawBuffer.length < 100) {
      return { success: true, plates: [], engine: 'offline_tesseract' };
    }

    // Drop excess queued background ticks so live scanning stays responsive
    if (this.pendingOcrCount >= 3) {
      return { success: true, plates: [], engine: 'offline_tesseract', skipped: true };
    }

    this.pendingOcrCount += 1;
    const run = this.ocrQueue.then(async () => {
      const startedAt = Date.now();
      const worker = await this.getOfflineWorker();

      // Build enhanced image pass(es)
      const variants = [];
      const enhancedFull = this.preprocessWithFfmpeg(
        rawBuffer,
        "scale='min(1280,iw)':-1,format=gray,eq=contrast=1.35:brightness=0.04,unsharp=5:5:1.0:5:5:0.0"
      );
      if (enhancedFull) variants.push(enhancedFull);

      const centerCrop = this.preprocessWithFfmpeg(
        rawBuffer,
        'crop=iw*0.76:ih*0.64:iw*0.12:ih*0.24,scale=1024:-1,format=gray,eq=contrast=1.5:brightness=0.05'
      );
      if (centerCrop) variants.push(centerCrop);

      if (variants.length === 0) {
        variants.push(rawBuffer);
      }

      const foundPlates = new Map();
      for (const variantBuf of variants) {
        const { data } = await worker.recognize(variantBuf);
        const extracted = this.extractPlatesFromOcrText(data?.text || '');
        const baseConf = typeof data?.confidence === 'number' && data.confidence > 0
          ? Math.min(0.99, Math.max(0.75, data.confidence / 100))
          : 0.88;

        for (const plate of extracted) {
          const prev = foundPlates.get(plate) || 0;
          if (baseConf > prev) foundPlates.set(plate, baseConf);
        }
        if (foundPlates.size > 0) break;
      }

      const plates = Array.from(foundPlates.entries()).map(([plate, confidence]) => ({
        plate,
        confidence,
        region: this.config.region,
        cameraId,
      }));

      if (plates.length > 0) {
        console.log(`🚘 [ANPR Offline OCR] Camera ${cameraId} detected plate: ${plates[0].plate} (${Math.round(plates[0].confidence * 100)}%) in ${Date.now() - startedAt}ms`);
      }

      return {
        success: true,
        plates,
        engine: 'offline_tesseract',
        processingTime: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      };
    });

    this.ocrQueue = run.catch(() => {});
    try {
      return await run;
    } finally {
      this.pendingOcrCount = Math.max(0, this.pendingOcrCount - 1);
    }
  }

  /**
   * Cloud-based detection using PlateRecognizer API
   */
  async cloudDetection(imageData) {
    const formData = new FormData();

    if (Buffer.isBuffer(imageData)) {
      formData.append('upload', imageData, { filename: 'frame.jpg' });
    } else if (typeof imageData === 'string') {
      if (imageData.startsWith('http')) {
        formData.append('upload', imageData);
      } else {
        const buffer = Buffer.from(imageData.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        formData.append('upload', buffer, { filename: 'frame.jpg' });
      }
    }

    formData.append('regions', this.config.region);

    const response = await axios.post(this.config.cloudUrl, formData, {
      headers: {
        ...formData.getHeaders(),
        'Authorization': `Token ${this.config.apiKey}`,
      },
      timeout: 10000,
    });

    const results = response.data.results || [];

    return {
      success: true,
      plates: results
        .filter((r) => r.score >= this.config.minConfidence)
        .map((r) => ({
          plate: r.plate.toUpperCase(),
          confidence: r.score,
          region: r.region?.code || this.config.region,
          bbox: r.box,
          vehicle: r.vehicle,
        })),
      processingTime: response.data.processing_time,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Local detection using OpenALPR
   */
  async localDetection(imageData) {
    const response = await axios.post(`${this.config.localUrl}/recognize`, {
      image: imageData.toString('base64'),
      regions: [this.config.region],
    }, {
      timeout: 10000,
    });

    const results = response.data.results || [];

    return {
      success: true,
      plates: results
        .filter((r) => r.confidence >= this.config.minConfidence * 100)
        .map((r) => ({
          plate: r.plate.toUpperCase(),
          confidence: r.confidence / 100,
          region: r.region,
          bbox: r.coordinates,
        })),
      timestamp: new Date().toISOString(),
    };
  }

  mockDetection() {
    return {
      success: true,
      plates: [],
      timestamp: new Date().toISOString(),
      mock: false,
    };
  }

  validateIndianPlate(plate) {
    const patterns = [
      /^[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}$/,
      /^\d{2}BH\d{4}[A-Z]{1,2}$/,
      /^[A-Z]{2}\d{2}[A-Z]{3}\d{4}$/,
    ];
    return patterns.some((pattern) => pattern.test(plate));
  }

  formatPlate(plate) {
    return plate
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .trim();
  }
}

export default new ANPRProcessor();

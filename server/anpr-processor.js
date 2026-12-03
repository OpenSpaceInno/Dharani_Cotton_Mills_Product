// ANPR Processing Module
// This module handles automatic license plate recognition from camera frames
import { captureRtspFrame } from './ffmpeg-helper.js';

class ANPRProcessor {
  constructor() {
    // Configuration for ANPR service
    this.config = {
      // Option 1: Local OpenALPR (if installed)
      localEnabled: false,
      localUrl: 'http://localhost:8080',
      
      // Option 2: Cloud ANPR API (PlateRecognizer.com - Free tier: 2500/month)
      cloudEnabled: true,
      cloudUrl: 'https://api.platerecognizer.com/v1/plate-reader/',
      apiKey: process.env.PLATERECOGNIZER_API_KEY || '', // Get free key from platerecognizer.com
      
      // Option 3: Mock mode strictly disabled
      mockEnabled: false,
      
      // Detection settings
      minConfidence: 0.7,
      region: 'in', // India - change to your region (us, eu, etc.)
    };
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
        return await this.cloudDetection(imageData);
      }

      if (this.config.localEnabled) {
        return await this.localDetection(imageData);
      }

      // If no external ANPR API key configured, do not hallucinate or mock
      return {
        success: true,
        plates: [],
        message: 'No external ANPR cloud service configured; onboard camera/FTP ANPR active'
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
   * Cloud-based detection using PlateRecognizer API
   */
  async cloudDetection(imageData) {
    const formData = new FormData();
    
    // Handle different image input types
    if (Buffer.isBuffer(imageData)) {
      formData.append('upload', new Blob([imageData], { type: 'image/jpeg' }), 'frame.jpg');
    } else if (typeof imageData === 'string') {
      if (imageData.startsWith('http')) {
        formData.append('upload', imageData);
      } else {
        const buffer = Buffer.from(imageData.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        formData.append('upload', new Blob([buffer], { type: 'image/jpeg' }), 'frame.jpg');
      }
    }

    formData.append('regions', this.config.region);

    const res = await fetch(this.config.cloudUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Token ${this.config.apiKey}`,
      },
      body: formData,
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`ANPR cloud API error: HTTP ${res.status}`);
    }

    const data = await res.json();
    const results = data.results || [];
    
    return {
      success: true,
      plates: results
        .filter(r => r.score >= this.config.minConfidence)
        .map(r => ({
          plate: r.plate.toUpperCase(),
          confidence: r.score,
          region: r.region?.code || this.config.region,
          bbox: r.box,
          vehicle: r.vehicle,
        })),
      processingTime: data.processing_time,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Local detection using OpenALPR
   */
  async localDetection(imageData) {
    const res = await fetch(`${this.config.localUrl}/recognize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image: imageData.toString('base64'),
        regions: [this.config.region],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`ANPR local API error: HTTP ${res.status}`);
    }

    const data = await res.json();
    const results = data.results || [];
    
    return {
      success: true,
      plates: results
        .filter(r => r.confidence >= this.config.minConfidence * 100)
        .map(r => ({
          plate: r.plate.toUpperCase(),
          confidence: r.confidence / 100,
          region: r.region,
          bbox: r.coordinates,
        })),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Mock detection disabled - returns empty
   */
  mockDetection(cameraId) {
    return {
      success: true,
      plates: [],
      timestamp: new Date().toISOString(),
      mock: false,
    };
  }

  /**
   * Extract frame from RTSP stream via bundled FFmpeg
   * @param {string} rtspUrl - RTSP stream URL
   * @param {number} timeoutMs - Capture timeout in milliseconds
   * @returns {Promise<Buffer>} JPEG image buffer
   */
  async captureFrame(rtspUrl, timeoutMs = 8000) {
    return await captureRtspFrame(rtspUrl, { timeoutMs });
  }

  /**
   * Validate Indian license plate format
   */
  validateIndianPlate(plate) {
    // Indian format: XX00XX0000 or XX00X0000
    // Examples: KA05AB1234, MH02C5678
    const patterns = [
      /^[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}$/,  // Standard format
      /^[A-Z]{2}\d{2}[A-Z]{3}\d{4}$/,    // New format (BH series)
    ];

    return patterns.some(pattern => pattern.test(plate));
  }

  /**
   * Format plate number to standard format
   */
  formatPlate(plate) {
    return plate
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '') // Remove special characters
      .trim();
  }
}

export default new ANPRProcessor();

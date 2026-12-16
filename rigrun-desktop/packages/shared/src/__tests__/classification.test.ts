// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import {
  ClassificationLevel,
  ClassificationLevelSchema,
  CLASSIFICATION_ORDER,
  CLOUD_ALLOWED_LEVELS,
  LOCAL_ONLY_LEVELS,
  BLOCKED_LEVELS,
  classificationRank,
  isAtLeastAsClassified,
  isCloudAllowed,
  isLocalOnly,
  isBlocked,
  isClassificationLevel,
} from '../classification';

describe('shared/classification — IL5 canonical classification', () => {
  // --------------------------------------------------------------------------
  // ClassificationLevel enum
  // --------------------------------------------------------------------------

  describe('ClassificationLevel constants', () => {
    it('should define all six IL5 levels', () => {
      expect(ClassificationLevel.UNCLASSIFIED).toBe('UNCLASSIFIED');
      expect(ClassificationLevel.CUI).toBe('CUI');
      expect(ClassificationLevel.FOUO).toBe('FOUO');
      expect(ClassificationLevel.SECRET).toBe('SECRET');
      expect(ClassificationLevel.TOP_SECRET).toBe('TOP_SECRET');
    });

    it('should have exactly 6 classification levels', () => {
      expect(Object.keys(ClassificationLevel)).toHaveLength(6);
    });
  });

  // --------------------------------------------------------------------------
  // ClassificationLevelSchema (Zod validation)
  // --------------------------------------------------------------------------

  describe('ClassificationLevelSchema', () => {
    it('should accept all valid classification levels', () => {
      for (const level of CLASSIFICATION_ORDER) {
        const result = ClassificationLevelSchema.safeParse(level);
        expect(result.success).toBe(true);
      }
    });

    it('should reject invalid levels', () => {
      const invalids = ['unclassified', 'Classified', 'INTERNAL', '', null, 42];
      for (const val of invalids) {
        const result = ClassificationLevelSchema.safeParse(val);
        expect(result.success).toBe(false);
      }
    });
  });

  // --------------------------------------------------------------------------
  // CLASSIFICATION_ORDER
  // --------------------------------------------------------------------------

  describe('CLASSIFICATION_ORDER', () => {
    it('should order levels from least to most sensitive', () => {
      expect(CLASSIFICATION_ORDER).toEqual([
        'UNCLASSIFIED',
        'FOUO',
        'CUI',
        // P3-158: CONFIDENTIAL was in Go's ValidClassifications and absent
        // here, so a CONFIDENTIAL conversation round-tripped as an unknown
        // value. Ranks above CUI/FOUO and below SECRET, matching
        // reclassifyDirection in go-server/internal/server/chat_handlers.go.
        'CONFIDENTIAL',
        'SECRET',
        'TOP_SECRET',
      ]);
    });

    it('should contain all 6 levels', () => {
      expect(CLASSIFICATION_ORDER).toHaveLength(6);
    });
  });

  // --------------------------------------------------------------------------
  // classificationRank
  // --------------------------------------------------------------------------

  describe('classificationRank', () => {
    it('should return 0 for UNCLASSIFIED (lowest)', () => {
      expect(classificationRank('UNCLASSIFIED')).toBe(0);
    });

    it('should return 1 for FOUO', () => {
      expect(classificationRank('FOUO')).toBe(1);
    });

    it('should return 2 for CUI', () => {
      expect(classificationRank('CUI')).toBe(2);
    });

    it('should return 3 for CONFIDENTIAL', () => {
      expect(classificationRank('CONFIDENTIAL')).toBe(3);
    });

    it('should return 4 for SECRET', () => {
      expect(classificationRank('SECRET')).toBe(4);
    });

    it('should return 5 for TOP_SECRET (highest)', () => {
      expect(classificationRank('TOP_SECRET')).toBe(5);
    });

    it('should return -1 for unknown values', () => {
      expect(classificationRank('BOGUS' as any)).toBe(-1);
    });
  });

  // --------------------------------------------------------------------------
  // isAtLeastAsClassified
  // --------------------------------------------------------------------------

  describe('isAtLeastAsClassified', () => {
    it('TOP_SECRET >= all levels', () => {
      for (const level of CLASSIFICATION_ORDER) {
        expect(isAtLeastAsClassified('TOP_SECRET', level)).toBe(true);
      }
    });

    it('UNCLASSIFIED >= only UNCLASSIFIED', () => {
      expect(isAtLeastAsClassified('UNCLASSIFIED', 'UNCLASSIFIED')).toBe(true);
      expect(isAtLeastAsClassified('UNCLASSIFIED', 'FOUO')).toBe(false);
      expect(isAtLeastAsClassified('UNCLASSIFIED', 'CUI')).toBe(false);
    });

    it('same level returns true', () => {
      for (const level of CLASSIFICATION_ORDER) {
        expect(isAtLeastAsClassified(level, level)).toBe(true);
      }
    });
  });

  // --------------------------------------------------------------------------
  // Routing bucket functions
  // --------------------------------------------------------------------------

  describe('routing buckets', () => {
    it('only UNCLASSIFIED is cloud-allowed', () => {
      expect(isCloudAllowed('UNCLASSIFIED')).toBe(true);
      expect(isCloudAllowed('CUI')).toBe(false);
      expect(isCloudAllowed('SECRET')).toBe(false);
      expect(CLOUD_ALLOWED_LEVELS).toEqual(['UNCLASSIFIED']);
    });

    it('CUI, FOUO and CONFIDENTIAL are local-only', () => {
      expect(isLocalOnly('CUI')).toBe(true);
      expect(isLocalOnly('FOUO')).toBe(true);
      // P3-158. CONFIDENTIAL joined the enum when the TS/Go divergence closed,
      // and it ranks above CUI -- so it is local-only for the same reason CUI
      // is. SECRET stays false here because it is BLOCKED outright rather than
      // routed locally; the next case pins that, and the two states must not
      // be conflated.
      expect(isLocalOnly('CONFIDENTIAL')).toBe(true);
      expect(isLocalOnly('UNCLASSIFIED')).toBe(false);
      expect(isLocalOnly('SECRET')).toBe(false);
      expect(LOCAL_ONLY_LEVELS).toEqual(['CUI', 'FOUO', 'CONFIDENTIAL']);
    });

    it('SECRET and TOP_SECRET are blocked', () => {
      expect(isBlocked('SECRET')).toBe(true);
      expect(isBlocked('TOP_SECRET')).toBe(true);
      expect(isBlocked('UNCLASSIFIED')).toBe(false);
      expect(isBlocked('CUI')).toBe(false);
      expect(BLOCKED_LEVELS).toEqual(['SECRET', 'TOP_SECRET']);
    });

    it('every level belongs to exactly one routing bucket', () => {
      for (const level of CLASSIFICATION_ORDER) {
        const buckets = [
          isCloudAllowed(level),
          isLocalOnly(level),
          isBlocked(level),
        ].filter(Boolean);
        expect(buckets).toHaveLength(1);
      }
    });
  });

  // --------------------------------------------------------------------------
  // isClassificationLevel type guard
  // --------------------------------------------------------------------------

  describe('isClassificationLevel', () => {
    it('should return true for valid levels', () => {
      expect(isClassificationLevel('UNCLASSIFIED')).toBe(true);
      expect(isClassificationLevel('CUI')).toBe(true);
      expect(isClassificationLevel('TOP_SECRET')).toBe(true);
    });

    it('should return false for invalid values', () => {
      expect(isClassificationLevel('INVALID')).toBe(false);
      expect(isClassificationLevel('')).toBe(false);
      expect(isClassificationLevel(null)).toBe(false);
      expect(isClassificationLevel(undefined)).toBe(false);
      expect(isClassificationLevel(42)).toBe(false);
    });
  });
});

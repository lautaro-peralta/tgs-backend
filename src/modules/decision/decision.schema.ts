// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { z } from 'zod';
import {
  paginationSchema,
  textSearchSchema,
  dateSearchSchema,
} from '../../shared/schemas/common.schema.js';

// ============================================================================
// SCHEMAS - Decision Search
// ============================================================================

/**
 * Schema for searching strategic decisions with multiple criteria.
 */
export const searchDecisionsSchema = paginationSchema
  .merge(textSearchSchema)
  .merge(dateSearchSchema)
  .extend({
    by: z.enum(['description', 'topic']).optional().default('description'),
  });

// ============================================================================
// SCHEMAS - Decision CRUD
// ============================================================================

const today = new Date();
today.setHours(0, 0, 0, 0);

/**
 * Zod schema for creating a new strategic decision.
 */
const decisionFields = z.object({
  /**
   * The ID of the theme associated with the decision.
   */
  topicId: z.number().int().positive(),
  /**
   * The description of the strategic decision.
   */
  description: z
    .string()
    .min(1, 'Strategic decision description is required'),
  /**
   * The start date of the strategic decision.
   * Must be greater than or equal to today.
   */
  startDate: z.coerce.date().refine((date) => date >= today, {
    message: 'The date must be greater than or equal to today',
  }),
  /**
   * The end date of the strategic decision.
   */
  endDate: z.coerce.date(),
});

const dateOrder = {
  message: 'The end date must be greater than or equal to the start date',
  path: ['endDate'],
};

function datesInOrder({ startDate, endDate }: { startDate?: Date; endDate?: Date }) {
  return !startDate || !endDate || endDate >= startDate;
}

export const createDecisionSchema = decisionFields.refine(datesInOrder, dateOrder);

/**
 * Zod schema for updating a strategic decision.
 * All fields are optional.
 */
export const updateDecisionSchema = decisionFields.partial().refine(datesInOrder, dateOrder);

// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: Apache-2.0

import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

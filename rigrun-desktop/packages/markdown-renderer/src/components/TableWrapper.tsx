// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import type { TableWrapperProps } from '../types';

/**
 * Responsive table wrapper that provides horizontal scrolling for
 * tables that exceed the container width.
 */
export const TableWrapper: React.FC<TableWrapperProps> = ({
  children,
  className,
}) => {
  return (
    <div
      className={`rigrun-table-wrapper${className ? ` ${className}` : ''}`}
      style={{
        width: '100%',
        overflowX: 'auto',
        margin: '16px 0',
        borderRadius: '8px',
        border: '1px solid rgba(77, 172, 176, 0.15)',
      }}
    >
      <div
        style={{
          minWidth: '100%',
          display: 'inline-block',
        }}
      >
        {children}
      </div>
    </div>
  );
};

export default TableWrapper;

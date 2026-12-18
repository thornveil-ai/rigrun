// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one import a component uses to get `t`.
 *
 * Components import from HERE rather than from `react-i18next` directly, and
 * the reason is the side-effect import on the next line. `useTranslation`
 * resolves against i18next's default instance, and that instance only exists
 * once `lib/i18n.ts` has run its `init`. In the app that is guaranteed, because
 * the root layout renders I18nProvider — but a unit test that mounts one
 * component, a Storybook story, and a Jest-style render harness all have no
 * provider, i18next has no instance, and `t('sidebar:title')` silently returns
 * the string `'sidebar:title'`. That failure mode renders, passes typecheck,
 * and looks like a translation bug rather than a missing bootstrap.
 *
 * Importing the initializer from the same module that hands out the hook makes
 * that unrepresentable: you cannot obtain `t` without having initialized the
 * thing `t` reads from.
 */
import './i18n';

export { useTranslation, Trans } from 'react-i18next';

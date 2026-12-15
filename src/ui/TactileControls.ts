import { createContext } from 'react';

// Settings editors can be portalled outside the settings window.
// React context keeps their physical controls local to the originating surface.
export const TactileControls = createContext(false);

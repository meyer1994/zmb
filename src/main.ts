import './style.css';

import { Game } from './game.ts';

const game = new Game('#world');
void game.init().then(() => game.start()).catch((error: unknown) => {
  console.error('Could not start the map viewer:', error);
});

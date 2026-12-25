//! The composer cast is independent of project, Mono and subagent artwork.
mod artwork;
mod choreography;
mod clash;
mod departure;
mod effects;
mod paint;
mod roster;
mod sprite;
mod thunder;
mod traversal;

pub(crate) use choreography::{Obstacle, Patrol, Stage};
pub(crate) use paint::{Ink, paint};
pub(crate) use roster::{Filter, choices};
use roster::{Hero, Power};

#[cfg(test)]
mod tests;

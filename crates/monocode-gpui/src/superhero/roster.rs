#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(super) enum Power {
    Heat,
    Surge,
    Flame,
    Rift,
    Thunder,
    Magnet,
    Shockwave,
    Grapple,
    Laser,
    Tide,
    Prism,
    Lasso,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Hero {
    pub id: &'static str,
    pub name: &'static str,
    pub team: &'static str,
    pub power: Power,
    pub primary: u32,
    pub shade: u32,
    pub glow: u32,
    pub quotes: [&'static str; 3],
}

const fn hero(
    id: &'static str,
    name: &'static str,
    team: &'static str,
    power: Power,
    colors: [u32; 3],
    quotes: [&'static str; 3],
) -> Hero {
    Hero {
        id,
        name,
        team,
        power,
        primary: colors[0],
        shade: colors[1],
        glow: colors[2],
        quotes,
    }
}

const AVENGERS: &str = "avengers-doomsday";
const LEAGUE: &str = "justice-league";

#[rustfmt::skip]
pub(super) const CAST: [Hero; 12] = [
    hero("doctor-doom", "Doctor Doom", AVENGERS, Power::Rift, [0x08ab72, 0x075946, 0x82ffb4],
        ["DOOM REIGNS.", "KNEEL BEFORE DOOM.", "ALL HOPE LIES IN DOOM."]),
    hero("thor", "Thor", AVENGERS, Power::Thunder, [0x4c83de, 0x243c77, 0x95efff],
        ["FOR ASGARD!", "FEEL THE THUNDER!", "BRING ME DOOM!"]),
    hero("captain-america", "Captain America", AVENGERS, Power::Shockwave, [0xea4754, 0x264782, 0xeaf3ff],
        ["AVENGERS, ASSEMBLE!", "ON YOUR LEFT!", "EYES UP!"]),
    hero("human-torch", "Human Torch", AVENGERS, Power::Flame, [0xe75331, 0x972336, 0xffb333],
        ["FLAME ON!", "SUPERNOVA!", "TOO HOT TO HANDLE!"]),
    hero("cyclops", "Cyclops", AVENGERS, Power::Laser, [0xea2348, 0x832141, 0xff9281],
        ["TO ME, MY X-MEN!", "OPTIC BLAST!", "HOLD THE LINE!"]),
    hero("magneto", "Magneto", AVENGERS, Power::Magnet, [0xe94879, 0x572351, 0xf498ff],
        ["FEAR MAGNETO!", "METAL OBEYS.", "BEND TO MY WILL!"]),
    hero("superman", "Superman", LEAGUE, Power::Heat, [0x409bff, 0xb02b40, 0xffec96],
        ["UP, UP AND AWAY!", "LOOK TO THE SKY!", "HOPE NEVER FALLS."]),
    hero("batman", "Batman", LEAGUE, Power::Grapple, [0x556281, 0x302047, 0xffce69],
        ["I AM VENGEANCE.", "I'M BATMAN.", "EYES IN THE DARK."]),
    hero("the-flash", "The Flash", LEAGUE, Power::Surge, [0xee403b, 0x962340, 0xffdf63],
        ["SPEED FORCE!", "TOO SLOW!", "BLINK AND MISS IT!"]),
    hero("wonder-woman", "Wonder Woman", LEAGUE, Power::Lasso, [0xffba39, 0xa73770, 0xffeaa7],
        ["FOR THEMYSCIRA!", "TRUTH PREVAILS!", "SHIELD UP!"]),
    hero("green-lantern", "Green Lantern", LEAGUE, Power::Prism, [0x37ca63, 0x17695b, 0xbaff84],
        ["IN BRIGHTEST DAY!", "WILLPOWER!", "NO EVIL ESCAPES!"]),
    hero("aquaman", "Aquaman", LEAGUE, Power::Tide, [0x1da8ea, 0x084d69, 0x98fff7],
        ["FOR ATLANTIS!", "RIDE THE TIDE!", "THE SEAS ANSWER!"]),
];

const GROUPS: [(&str, &str); 3] = [
    ("all", "All Heroes"),
    (AVENGERS, "Avengers: Doomsday"),
    (LEAGUE, "Justice League"),
];

pub(crate) fn choices() -> impl Iterator<Item = (&'static str, &'static str)> {
    GROUPS
        .into_iter()
        .chain(CAST.iter().map(|hero| (hero.id, hero.name)))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Filter(&'static str);

impl Filter {
    pub fn parse(value: &str) -> Self {
        Self(
            choices()
                .find(|(id, _)| *id == value)
                .map_or("all", |(id, _)| id),
        )
    }

    pub fn id(self) -> &'static str {
        self.0
    }

    pub(super) fn cycle_len(self) -> usize {
        match self.0 {
            "all" => CAST.len(),
            AVENGERS | LEAGUE => CAST.len() / 2,
            _ => 1,
        }
    }

    pub(super) fn pick(self, ordinal: usize) -> Hero {
        // Interleave both teams during patrols, while the menu groups them.
        if self.0 == "all" {
            let slot = ordinal % CAST.len();
            return CAST[slot / 2 + (slot % 2) * (CAST.len() / 2)];
        }
        let mut pool = CAST
            .into_iter()
            .filter(|h| h.team == self.0 || h.id == self.0);
        pool.nth(ordinal % self.cycle_len())
            .expect("validated hero selection")
    }
}

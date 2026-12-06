// Built-in reference data: exercise library and common foods.

const EXERCISES = [
  // Chest
  ['Bench Press', 'Chest'], ['Incline Bench Press', 'Chest'], ['Dumbbell Bench Press', 'Chest'],
  ['Incline Dumbbell Press', 'Chest'], ['Chest Fly', 'Chest'], ['Cable Crossover', 'Chest'],
  ['Push-up', 'Chest'], ['Dips', 'Chest'],
  // Back
  ['Deadlift', 'Back'], ['Pull-up', 'Back'], ['Chin-up', 'Back'], ['Lat Pulldown', 'Back'],
  ['Barbell Row', 'Back'], ['Dumbbell Row', 'Back'], ['Seated Cable Row', 'Back'],
  ['T-Bar Row', 'Back'], ['Face Pull', 'Back'],
  // Legs
  ['Squat', 'Legs'], ['Front Squat', 'Legs'], ['Leg Press', 'Legs'], ['Romanian Deadlift', 'Legs'],
  ['Lunges', 'Legs'], ['Bulgarian Split Squat', 'Legs'], ['Leg Extension', 'Legs'],
  ['Leg Curl', 'Legs'], ['Hip Thrust', 'Legs'], ['Calf Raise', 'Legs'], ['Goblet Squat', 'Legs'],
  // Shoulders
  ['Overhead Press', 'Shoulders'], ['Dumbbell Shoulder Press', 'Shoulders'], ['Arnold Press', 'Shoulders'],
  ['Lateral Raise', 'Shoulders'], ['Rear Delt Fly', 'Shoulders'], ['Upright Row', 'Shoulders'],
  // Arms
  ['Barbell Curl', 'Arms'], ['Dumbbell Curl', 'Arms'], ['Hammer Curl', 'Arms'], ['Preacher Curl', 'Arms'],
  ['Tricep Pushdown', 'Arms'], ['Skull Crusher', 'Arms'], ['Overhead Tricep Extension', 'Arms'],
  ['Close-Grip Bench Press', 'Arms'],
  // Core
  ['Plank', 'Core'], ['Crunch', 'Core'], ['Hanging Leg Raise', 'Core'], ['Russian Twist', 'Core'],
  ['Cable Crunch', 'Core'], ['Ab Wheel', 'Core'],
  // Cardio (reps = minutes, weight = km)
  ['Running', 'Cardio'], ['Treadmill', 'Cardio'], ['Cycling', 'Cardio'], ['Rowing', 'Cardio'],
  ['Elliptical', 'Cardio'], ['Jump Rope', 'Cardio'], ['Walking', 'Cardio'], ['Swimming', 'Cardio'],
].map(([name, group]) => ({ name, group }));

const MUSCLE_GROUPS = ['Chest', 'Back', 'Legs', 'Shoulders', 'Arms', 'Core', 'Cardio'];

// Rough values per typical serving. Shown as quick-fill suggestions; always editable.
const FOODS = [
  ['2 eggs (boiled)', 155, 13], ['3-egg omelette', 280, 19], ['Oatmeal (1 cup cooked)', 160, 6],
  ['Greek yogurt (200 g)', 130, 20], ['Banana', 105, 1], ['Apple', 95, 0],
  ['Toast with peanut butter', 270, 10], ['Protein shake (1 scoop)', 120, 24],
  ['Chicken breast (150 g)', 250, 46], ['Salmon (150 g)', 310, 33], ['Tuna (1 can)', 130, 29],
  ['Paneer (100 g)', 265, 18], ['Tofu (150 g)', 120, 13], ['Rice (1 cup cooked)', 205, 4],
  ['Roti / chapati (1)', 105, 3], ['Dal (1 bowl)', 180, 12], ['Rajma / chana (1 bowl)', 230, 13],
  ['Mixed salad', 80, 3], ['Pasta (1 plate)', 400, 14], ['Sandwich', 350, 18],
  ['Burger', 550, 28], ['Pizza (2 slices)', 570, 24], ['Burrito', 600, 27],
  ['Almonds (handful, 28 g)', 165, 6], ['Milk (1 glass)', 150, 8], ['Coffee with milk', 60, 3],
  ['Cottage cheese (1 cup)', 220, 25], ['Sweet potato (medium)', 115, 2],
  ['Poha (1 plate)', 250, 5], ['Idli (3) with sambar', 280, 10], ['Dosa with chutney', 330, 7],
].map(([name, kcal, protein]) => ({ name, kcal, protein }));
